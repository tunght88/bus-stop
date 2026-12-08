// Kết nối WebSocket tới server (/ws) cho màn Bản đồ: server hỏi VinBus/timbus rồi đẩy vị trí xe
// về, điện thoại chỉ việc vẽ. Một kết nối dùng chung, theo dõi nhiều tuyến cùng lúc (mỗi tuyến
// một id). Mất kết nối thì tự nối lại (chờ tăng dần); màn Bản đồ tự hỏi trực tiếp khi socket im lặng.
import { SERVER } from "./net";
import { logSocket } from "./netlog";

const lastFrame = new Map(); // id -> lúc nhận khung trước (để ghi khoảng cách giữa hai lần đẩy)
const shortId = (id) => {
  const code = String(id).split("#").pop();
  return code ? `tuyến ${code}` : "tất cả";
};

const URL = `${SERVER.replace(/^http/, "ws")}/ws`;

let ws = null;
let open = false;
let retry = 0;
let retryTimer = null;
let watches = new Map(); // id -> { type: "watch", id, stationId, lat, lng, fleet }
const listeners = new Set();

const sentAt = new Map(); // id -> lúc gửi watch

function sendRaw(message) {
  if (!open) return false;
  try {
    ws.send(JSON.stringify(message));
    if (message.type === "watch") {
      sentAt.set(message.id, Date.now());
      lastFrame.delete(message.id);
      logSocket(`→ watch ${shortId(message.id)}`);
    } else if (message.type === "unwatch") {
      logSocket(`→ unwatch ${message.id ? shortId(message.id) : "tất cả"}`);
    }
    return true;
  } catch {
    return false;
  }
}

function connect() {
  if (ws || retryTimer || !watches.size) return;
  let socket;
  try {
    socket = new WebSocket(URL);
  } catch {
    scheduleRetry();
    return;
  }
  ws = socket;
  const t0 = Date.now();
  logSocket(`Đang kết nối ${URL}`, { url: URL });
  socket.onopen = () => {
    open = true;
    retry = 0;
    logSocket("Đã kết nối", { url: URL, ms: Date.now() - t0, status: 101 });
    for (const message of watches.values()) sendRaw(message);
  };
  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!message?.id || !watches.has(message.id)) return;
    const now = Date.now();
    const prev = lastFrame.get(message.id);
    lastFrame.set(message.id, now);
    const sent = sentAt.get(message.id);
    if (message.type === "error") {
      logSocket(`← lỗi ${shortId(message.id)}: ${message.error || ""}`, { error: message.error || "lỗi", status: 0 });
    } else if (message.type === "map") {
      const buses = message.data?.buses || [];
      const stale = buses.filter((bus) => bus.stale).length;
      logSocket(
        `← ${shortId(message.id)} · ${buses.length} xe${stale ? ` (${stale} cũ)` : ""}` +
          (prev ? ` · sau ${((now - prev) / 1000).toFixed(1)} s` : " · lần đầu"),
        {
          // Chỉ lần đầu mới tính thời gian chờ (gửi watch → có dữ liệu). Các lần sau server tự đẩy
          // theo nhịp ~5 s, khoảng cách đã ghi trong dòng chữ, không tính là "chậm".
          ms: prev ? null : sent ? now - sent : null,
          size: String(event.data).length,
          status: 200,
        }
      );
    }
    for (const fn of listeners) fn(message);
  };
  socket.onclose = (event) => {
    ws = null;
    open = false;
    logSocket(`Mất kết nối (mã ${event?.code ?? "?"})`, { ms: Date.now() - t0, status: 0, error: "đóng" });
    scheduleRetry();
  };
  socket.onerror = () => {
    // onclose theo sau.
  };
}

function scheduleRetry() {
  if (retryTimer || !watches.size) return;
  const wait = Math.min(60000, 1500 * 2 ** retry);
  retry += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, wait);
}

// Đặt danh sách theo dõi (thay danh sách cũ): [{ id, stationId, lat, lng, fleet }].
export function setWatches(list) {
  const next = new Map(list.map((item) => [item.id, { type: "watch", ...item }]));
  for (const id of watches.keys()) if (!next.has(id)) sendRaw({ type: "unwatch", id });
  for (const [id, message] of next) {
    const old = watches.get(id);
    if (!old || JSON.stringify(old) !== JSON.stringify(message)) sendRaw(message);
  }
  watches = next;
  if (!watches.size) {
    clearTimeout(retryTimer);
    retryTimer = null;
    retry = 0;
    if (ws) {
      // Bỏ kết nối cũ ngay (không chờ onclose): quay lại app là nối mới được liền.
      const old = ws;
      ws = null;
      open = false;
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {}
    }
    return;
  }
  connect();
}

// Gửi lại các lượt theo dõi (server đã quên, hoặc im lặng quá lâu).
export function rewatch() {
  if (!open) {
    connect();
    return;
  }
  for (const message of watches.values()) sendRaw(message);
}

export function isOpen() {
  return open;
}

export function onMapMessage(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
