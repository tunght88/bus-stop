// Kết nối WebSocket tới server (/ws) cho màn Bản đồ: server hỏi VinBus/timbus rồi đẩy vị trí xe
// về, điện thoại chỉ việc vẽ. Một kết nối dùng chung, theo dõi nhiều tuyến cùng lúc (mỗi tuyến
// một id). Mất kết nối thì tự nối lại (chờ tăng dần); màn Bản đồ tự hỏi trực tiếp khi socket im lặng.
import { SERVER } from "./net";

const URL = `${SERVER.replace(/^http/, "ws")}/ws`;

let ws = null;
let open = false;
let retry = 0;
let retryTimer = null;
let watches = new Map(); // id -> { type: "watch", id, stationId, lat, lng, fleet }
const listeners = new Set();

function sendRaw(message) {
  if (!open) return false;
  try {
    ws.send(JSON.stringify(message));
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
  socket.onopen = () => {
    open = true;
    retry = 0;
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
    for (const fn of listeners) fn(message);
  };
  socket.onclose = () => {
    ws = null;
    open = false;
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
    if (ws) ws.close();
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
