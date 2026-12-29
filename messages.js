// Lời nhắn công khai gửi cho admin: lưu ở bảng app_messages, ai vào web cũng xem được.
// Đọc/ghi qua máy chủ (chủ bảng) nên không phụ thuộc chính sách RLS của Supabase.
const { db, hasDb } = require("./db.js");

const MAX_BODY = 1000;
const MAX_NAME = 60;
const LIST_LIMIT = 50;

// Chống spam đơn giản: mỗi IP chỉ gửi một lời nhắn trong khoảng này.
const POST_COOLDOWN_MS = 20 * 1000;
const lastPost = new Map();

function unavailable() {
  const error = new Error("Máy chủ chưa cấu hình cơ sở dữ liệu nên chưa lưu được lời nhắn.");
  error.status = 503;
  return error;
}

async function listMessages(limit = LIST_LIMIT) {
  if (!hasDb()) throw unavailable();
  const count = Math.min(Math.max(Number(limit) || LIST_LIMIT, 1), 100);
  const pg = await db();
  const { rows } = await pg.query(
    "SELECT id, name, body, created_at FROM app_messages ORDER BY created_at DESC, id DESC LIMIT $1",
    [count]
  );
  return rows;
}

async function addMessage({ name, body }, ip) {
  if (!hasDb()) throw unavailable();
  const text = String(body == null ? "" : body).trim().slice(0, MAX_BODY);
  if (!text) {
    const error = new Error("Hãy nhập nội dung lời nhắn.");
    error.status = 400;
    throw error;
  }
  const who = String(name == null ? "" : name).trim().slice(0, MAX_NAME) || null;
  const key = String(ip || "");
  const now = Date.now();
  if (key) {
    const previous = lastPost.get(key);
    if (previous && now - previous < POST_COOLDOWN_MS) {
      const error = new Error("Bạn vừa gửi một lời nhắn, chờ chút rồi gửi tiếp nhé.");
      error.status = 429;
      throw error;
    }
  }
  const pg = await db();
  const { rows } = await pg.query(
    "INSERT INTO app_messages (name, body) VALUES ($1, $2) RETURNING id, name, body, created_at",
    [who, text]
  );
  if (key) {
    lastPost.set(key, now);
    if (lastPost.size > 5000) lastPost.clear();
  }
  return rows[0];
}

module.exports = { listMessages, addMessage };
