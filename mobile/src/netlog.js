// Nhật ký mạng trong app (giống tab Network của trình duyệt): ghi mọi lần gọi fetch và các
// khung WebSocket của màn Bản đồ, để biết request nào chậm / lỗi. Chỉ giữ trong bộ nhớ.
const MAX = 300;
let entries = [];
let nextId = 1;
let installed = false;
const listeners = new Set();
let notifyTimer = null;

function notify() {
  // Gộp nhiều thay đổi liền nhau thành một lần vẽ lại.
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    for (const fn of listeners) fn(entries);
  }, 250);
}

function push(entry) {
  const item = { id: nextId++, start: Date.now(), ...entry };
  entries = [item, ...entries].slice(0, MAX);
  notify();
  return item;
}

function update(item, patch) {
  entries = entries.map((entry) => (entry.id === item.id ? { ...entry, ...patch } : entry));
  notify();
}

// Ghi một sự kiện WebSocket: kind "ws", text là tóm tắt (mở, đóng, watch, map…).
export function logSocket(text, extra = {}) {
  push({ kind: "ws", method: "WS", text, ...extra });
}

export function getEntries() {
  return entries;
}

export function clearEntries() {
  entries = [];
  notify();
}

export function onEntries(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Bọc fetch toàn cục: gọi một lần khi mở app, trước mọi request.
export function installNetLog() {
  if (installed || typeof global.fetch !== "function") return;
  installed = true;
  const original = global.fetch.bind(global);
  global.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url || String(input);
    const method = String(init?.method || input?.method || "GET").toUpperCase();
    const item = push({ kind: "http", method, url, pending: true });
    const t0 = Date.now();
    try {
      const res = await original(input, init);
      const size = Number(res.headers?.get?.("content-length")) || null;
      // ms = tới khi có header; total = tới khi đọc xong nội dung (như cột Time của trình duyệt).
      update(item, { pending: false, status: res.status, ms: Date.now() - t0, size });
      for (const name of ["text", "json"]) {
        const read = res[name];
        if (typeof read !== "function") continue;
        res[name] = async (...args) => {
          try {
            const body = await read.apply(res, args);
            const length = typeof body === "string" ? body.length : null;
            update(item, { total: Date.now() - t0, size: size || length });
            return body;
          } catch (error) {
            update(item, { total: Date.now() - t0, error: "Đọc nội dung lỗi" });
            throw error;
          }
        };
      }
      return res;
    } catch (error) {
      const aborted = error?.name === "AbortError";
      update(item, {
        pending: false,
        status: 0,
        ms: Date.now() - t0,
        error: aborted ? "Hết thời gian chờ (hủy)" : error?.message || "Lỗi mạng",
      });
      throw error;
    }
  };
}
