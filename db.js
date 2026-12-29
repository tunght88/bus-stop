// Kết nối PostgreSQL dùng chung (tài khoản người dùng + bộ đệm dữ liệu tuyến/điểm).
// DATABASE_URL: chuỗi kết nối (Supabase: dùng "Session pooler"). Không có thì app chạy
// không DB: đăng nhập tắt, bộ đệm chỉ nằm trong RAM.
const DATABASE_URL = process.env.DATABASE_URL || "";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_users (
  id BIGSERIAL PRIMARY KEY,
  google_sub TEXT UNIQUE NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  picture TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS app_sessions_user ON app_sessions(user_id);
CREATE TABLE IF NOT EXISTS app_user_data (
  user_id BIGINT PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  favorites JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Bộ đệm dữ liệu cố định lấy từ timbus/VinBus: danh mục điểm, điểm gộp, lộ trình tuyến.
CREATE TABLE IF NOT EXISTS app_cache (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  value JSONB,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key)
);
-- Lời nhắn công khai gửi cho admin: ai cũng gửi được, ai vào web cũng xem được (qua máy chủ).
CREATE TABLE IF NOT EXISTS app_messages (
  id BIGSERIAL PRIMARY KEY,
  name TEXT,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_messages_created ON app_messages(created_at DESC);
-- Supabase mở schema public qua REST API: bật RLS, không policy nào,
-- để chỉ máy chủ (chủ bảng) đọc ghi được.
ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_user_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_messages ENABLE ROW LEVEL SECURITY;
`;

let pool = null;
let ready = null;
let failedAt = 0;
let lastError = null;
const RETRY_MS = 60 * 1000;

function hasDb() {
  return Boolean(DATABASE_URL);
}

function db() {
  if (!DATABASE_URL) {
    const error = new Error("Máy chủ chưa cấu hình cơ sở dữ liệu.");
    error.status = 503;
    return Promise.reject(error);
  }
  if (!pool) {
    const { Pool } = require("pg");
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
    pool.on("error", (error) => console.log(`Lỗi kết nối DB: ${error.message}`));
  }
  // Kết nối lỗi (sai mật khẩu, pooler chặn...) thì nghỉ 1 phút rồi mới thử lại:
  // thử liên tục với mật khẩu sai sẽ khiến Supabase chặn luôn (ECIRCUITBREAKER).
  if (!ready && Date.now() - failedAt < RETRY_MS) return Promise.reject(lastError);
  if (!ready) {
    ready = pool
      .query(SCHEMA)
      .then(() => pool)
      .catch((error) => {
        ready = null;
        failedAt = Date.now();
        lastError = error;
        console.log(`Không kết nối được DB (${error.code || ""}): ${error.message}`);
        throw error;
      });
  }
  return ready;
}

module.exports = { db, hasDb };
