// Kênh WebSocket cho bản đồ: trình duyệt/app "theo dõi" một điểm (+ tuyến), server hỏi nguồn
// MỘT lần cho mỗi điểm rồi đẩy vị trí xe tới mọi người đang xem điểm đó — không ai phải
// tự hỏi /api/map định kỳ, và nhiều người xem cùng điểm không nhân số lần hỏi VinBus/timbus.
//
// Giao thức (JSON). Một kết nối theo dõi được nhiều điểm/tuyến cùng lúc, phân biệt bằng id
// (app chọn nhiều tuyến: mỗi tuyến một lượt theo dõi):
//   client → server  { type: "watch", id, stationId, lat, lng, fleet }   thêm/đổi lượt theo dõi id
//                    { type: "unwatch", id }                           bỏ lượt id (không có id: bỏ hết)
//   server → client  { type: "map", id, at, data }      data giống /api/map
//                    { type: "error", id, error }
const { WebSocketServer } = require("ws");

const PUSH_MS = 5000; // nghỉ giữa hai lần hỏi nguồn của một điểm
const REUSE_MS = 60000; // người mới vào: gửi ngay bản gần nhất nếu chưa quá 1 phút
const PING_MS = 25000; // giữ kết nối qua proxy của Render, bỏ kết nối chết
const MAX_CHANNELS = 300;
const MAX_CLIENTS = 1000;
const MAX_WATCHES = 8; // mỗi kết nối

module.exports = function attachMapSocket(server, { parseStop, mapBuses, log = () => {} }) {
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 2048 });
  const channels = new Map();

  function send(ws, text) {
    if (ws.readyState === ws.OPEN) ws.send(text);
  }

  function frame(id, channel) {
    return `{"type":"map","id":${JSON.stringify(id)},"at":${channel.lastAt},"data":${channel.lastJson}}`;
  }

  // Mỗi kênh: các cặp (kết nối, id lượt theo dõi) đang chờ dữ liệu của điểm + tuyến này.
  function eachWatcher(channel, fn) {
    for (const [ws, ids] of channel.watchers) for (const id of ids) fn(ws, id);
  }

  async function tick(channel) {
    channel.timer = null;
    if (!channel.watchers.size) {
      channels.delete(channel.key);
      return;
    }
    channel.running = true;
    try {
      const { stationId, lat, lng, fleet } = channel.stop;
      const data = await mapBuses(stationId, lat, lng, fleet);
      channel.lastJson = JSON.stringify(data);
      channel.lastAt = Date.now();
      eachWatcher(channel, (ws, id) => send(ws, frame(id, channel)));
    } catch (error) {
      const message = error?.message || "Không lấy được vị trí xe.";
      eachWatcher(channel, (ws, id) => send(ws, JSON.stringify({ type: "error", id, error: message })));
    } finally {
      channel.running = false;
    }
    if (channel.watchers.size) channel.timer = setTimeout(() => tick(channel), PUSH_MS);
    else channels.delete(channel.key);
  }

  function leave(ws, id) {
    const channel = ws.watches.get(id);
    if (!channel) return;
    ws.watches.delete(id);
    const ids = channel.watchers.get(ws);
    if (ids) {
      ids.delete(id);
      if (!ids.size) channel.watchers.delete(ws);
    }
    if (!channel.watchers.size && channel.timer) {
      clearTimeout(channel.timer);
      channels.delete(channel.key);
    }
  }

  function leaveAll(ws) {
    for (const id of [...ws.watches.keys()]) leave(ws, id);
  }

  function fail(ws, id, error) {
    send(ws, JSON.stringify({ type: "error", id, error }));
  }

  function watch(ws, message) {
    const id = String(message.id ?? "").slice(0, 300);
    const parsed = parseStop(message);
    if (parsed.error) {
      fail(ws, id, parsed.error);
      return;
    }
    const stop = parsed.stop;
    const key = `${stop.stationId}|${stop.lat}|${stop.lng}|${stop.fleet}`;
    if (ws.watches.get(id)?.key === key) return; // đang theo dõi đúng điểm này
    leave(ws, id);
    if (ws.watches.size >= MAX_WATCHES) {
      fail(ws, id, "Theo dõi quá nhiều tuyến cùng lúc.");
      return;
    }
    let channel = channels.get(key);
    if (!channel) {
      if (channels.size >= MAX_CHANNELS) {
        fail(ws, id, "Máy chủ đang bận, thử lại sau.");
        return;
      }
      channel = { key, stop, watchers: new Map(), timer: null, running: false, lastJson: null, lastAt: 0 };
      channels.set(key, channel);
    }
    ws.watches.set(id, channel);
    if (!channel.watchers.has(ws)) channel.watchers.set(ws, new Set());
    channel.watchers.get(ws).add(id);
    if (channel.lastJson && Date.now() - channel.lastAt < REUSE_MS) send(ws, frame(id, channel));
    // Kênh mới (chưa chạy vòng hỏi nào): hỏi ngay.
    if (!channel.timer && !channel.running) tick(channel);
  }

  wss.on("connection", (ws) => {
    if (wss.clients.size > MAX_CLIENTS) {
      ws.close(1013, "busy");
      return;
    }
    ws.watches = new Map();
    ws.alive = true;
    ws.on("pong", () => {
      ws.alive = true;
    });
    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message?.type === "watch") watch(ws, message);
      else if (message?.type === "unwatch") {
        if (message.id == null) leaveAll(ws);
        else leave(ws, String(message.id).slice(0, 300));
      }
    });
    ws.on("close", () => leaveAll(ws));
    ws.on("error", () => leaveAll(ws));
  });

  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, PING_MS);
  ping.unref();
  wss.on("close", () => clearInterval(ping));

  log("WebSocket bản đồ: /ws");
  return {
    stats: () => ({ clients: wss.clients.size, channels: channels.size }),
  };
};
