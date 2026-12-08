// Kênh WebSocket cho bản đồ: trình duyệt "theo dõi" một điểm (+ tuyến), server hỏi nguồn
// MỘT lần cho mỗi điểm rồi đẩy vị trí xe tới mọi người đang xem điểm đó — không ai phải
// tự hỏi /api/map định kỳ, và nhiều người xem cùng điểm không nhân số lần hỏi VinBus/timbus.
//
// Giao thức (JSON):
//   client → server  { type: "watch", id, stationId, lat, lng, fleet }   (mỗi kết nối theo dõi 1 điểm)
//                    { type: "unwatch" }
//   server → client  { type: "map", id, at, data }      data giống /api/map
//                    { type: "error", id, error }
const { WebSocketServer } = require("ws");

const PUSH_MS = 5000; // nghỉ giữa hai lần hỏi nguồn của một điểm
const REUSE_MS = 60000; // người mới vào: gửi ngay bản gần nhất nếu chưa quá 1 phút
const PING_MS = 25000; // giữ kết nối qua proxy của Render, bỏ kết nối chết
const MAX_CHANNELS = 300;
const MAX_CLIENTS = 1000;

module.exports = function attachMapSocket(server, { parseStop, mapBuses, log = () => {} }) {
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 2048 });
  const channels = new Map();

  function send(ws, text) {
    if (ws.readyState === ws.OPEN) ws.send(text);
  }

  function frame(client, channel) {
    return `{"type":"map","id":${JSON.stringify(client.watchId)},"at":${channel.lastAt},"data":${channel.lastJson}}`;
  }

  async function tick(channel) {
    channel.timer = null;
    if (!channel.clients.size) {
      channels.delete(channel.key);
      return;
    }
    try {
      const { stationId, lat, lng, fleet } = channel.stop;
      const data = await mapBuses(stationId, lat, lng, fleet);
      channel.lastJson = JSON.stringify(data);
      channel.lastAt = Date.now();
      for (const ws of channel.clients) send(ws, frame(ws, channel));
    } catch (error) {
      const message = error?.message || "Không lấy được vị trí xe.";
      for (const ws of channel.clients) {
        send(ws, JSON.stringify({ type: "error", id: ws.watchId, error: message }));
      }
    }
    if (channel.clients.size) channel.timer = setTimeout(() => tick(channel), PUSH_MS);
    else channels.delete(channel.key);
  }

  function leave(ws) {
    const channel = ws.channel;
    ws.channel = null;
    ws.watchId = null;
    if (!channel) return;
    channel.clients.delete(ws);
    if (!channel.clients.size && channel.timer) {
      clearTimeout(channel.timer);
      channels.delete(channel.key);
    }
  }

  function watch(ws, message) {
    const parsed = parseStop(message);
    if (parsed.error) {
      send(ws, JSON.stringify({ type: "error", id: message.id ?? null, error: parsed.error }));
      return;
    }
    const stop = parsed.stop;
    const key = `${stop.stationId}|${stop.lat}|${stop.lng}|${stop.fleet}`;
    leave(ws);
    let channel = channels.get(key);
    if (!channel) {
      if (channels.size >= MAX_CHANNELS) {
        send(ws, JSON.stringify({ type: "error", id: message.id ?? null, error: "Máy chủ đang bận, thử lại sau." }));
        return;
      }
      channel = { key, stop, clients: new Set(), timer: null, lastJson: null, lastAt: 0 };
      channels.set(key, channel);
    }
    ws.watchId = String(message.id ?? "").slice(0, 300);
    ws.channel = channel;
    channel.clients.add(ws);
    if (channel.lastJson && Date.now() - channel.lastAt < REUSE_MS) send(ws, frame(ws, channel));
    // Điểm mới (chưa chạy vòng hỏi nào): hỏi ngay.
    if (channel.clients.size === 1 && !channel.timer && !channel.running) {
      channel.running = true;
      tick(channel).finally(() => {
        channel.running = false;
      });
    }
  }

  wss.on("connection", (ws) => {
    if (wss.clients.size > MAX_CLIENTS) {
      ws.close(1013, "busy");
      return;
    }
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
      else if (message?.type === "unwatch") leave(ws);
    });
    ws.on("close", () => leave(ws));
    ws.on("error", () => leave(ws));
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
