// Tài khoản người dùng: đăng nhập Google, phiên đăng nhập và dữ liệu (điểm yêu thích)
// lưu trong PostgreSQL. Cấu hình bằng biến môi trường:
//   DATABASE_URL      chuỗi kết nối Postgres (Supabase: dùng "Session pooler")
//   GOOGLE_CLIENT_ID  OAuth client ID loại "Web application" của Google Cloud
const https = require("https");
const crypto = require("crypto");

const DATABASE_URL = process.env.DATABASE_URL || "";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const SESSION_COOKIE = "bus_sid";
const SESSION_DAYS = 60;
const MAX_BODY = 64 * 1024;
const MAX_FAVORITES = 200;

let pool = null;
let ready = null;

function enabled() {
  return Boolean(DATABASE_URL && GOOGLE_CLIENT_ID);
}

function db() {
  if (!DATABASE_URL) throw httpError(503, "Máy chủ chưa cấu hình cơ sở dữ liệu.");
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
  if (!ready) {
    ready = pool
      .query(
        `CREATE TABLE IF NOT EXISTS app_users (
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
         -- Supabase mở schema public qua REST API: bật RLS, không policy nào,
         -- để chỉ máy chủ (chủ bảng) đọc ghi được.
         ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
         ALTER TABLE app_sessions ENABLE ROW LEVEL SECURITY;
         ALTER TABLE app_user_data ENABLE ROW LEVEL SECURITY;`
      )
      .then(() => pool)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function send(res, status, payload, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      reject(httpError(415, "Cần gửi JSON."));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(httpError(413, "Dữ liệu quá lớn."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(httpError(400, "JSON không hợp lệ."));
      }
    });
    req.on("error", reject);
  });
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim());
  }
  return out;
}

function isSecure(req) {
  return req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket.encrypted);
}

function sessionCookie(req, token, maxAge) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isSecure(req)) parts.push("Secure");
  return parts.join("; ");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Google tự kiểm chữ ký của ID token; ở đây kiểm thêm người nhận, hạn và email.
function verifyGoogleToken(credential) {
  return new Promise((resolve, reject) => {
    const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`;
    const req = https.get(url, { timeout: 10000 }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let info;
        try {
          info = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          reject(httpError(502, "Google trả về dữ liệu lạ."));
          return;
        }
        const issuer = info.iss === "accounts.google.com" || info.iss === "https://accounts.google.com";
        const fresh = Number(info.exp) * 1000 > Date.now();
        const verified = info.email_verified === true || info.email_verified === "true";
        if (res.statusCode !== 200 || info.aud !== GOOGLE_CLIENT_ID || !issuer || !fresh || !info.sub) {
          reject(httpError(401, "Đăng nhập Google không hợp lệ."));
          return;
        }
        if (!info.email || !verified) {
          reject(httpError(401, "Tài khoản Google chưa xác minh email."));
          return;
        }
        resolve(info);
      });
    });
    req.on("timeout", () => req.destroy(new Error("Google không phản hồi.")));
    req.on("error", (error) => reject(httpError(502, error.message)));
  });
}

async function currentUser(req) {
  const token = cookies(req)[SESSION_COOKIE];
  if (!token || !/^[\w-]{20,100}$/.test(token)) return null;
  const pg = await db();
  const { rows } = await pg.query(
    `SELECT u.id, u.email, u.name, u.picture
       FROM app_sessions s JOIN app_users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)]
  );
  return rows[0] || null;
}

async function loadFavorites(userId) {
  const pg = await db();
  const { rows } = await pg.query("SELECT favorites FROM app_user_data WHERE user_id = $1", [userId]);
  return rows[0] ? rows[0].favorites : [];
}

function cleanText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function cleanFavorites(list) {
  if (!Array.isArray(list)) throw httpError(400, "Danh sách yêu thích không hợp lệ.");
  return list.slice(0, MAX_FAVORITES).flatMap((stop) => {
    if (!stop || typeof stop !== "object" || !cleanText(stop.name, 200)) return [];
    const num = (value) => (Number.isFinite(Number(value)) && value !== "" && value !== null ? Number(value) : null);
    return [
      {
        id: cleanText(String(stop.id ?? ""), 40),
        name: cleanText(stop.name, 200),
        street: cleanText(stop.street, 200),
        routes: Array.isArray(stop.routes)
          ? stop.routes.filter((code) => typeof code === "string").slice(0, 60).map((code) => code.slice(0, 12))
          : [],
        lat: num(stop.lat),
        lng: num(stop.lng),
      },
    ];
  });
}

function publicUser(user) {
  return { email: user.email, name: user.name || user.email, picture: user.picture || "" };
}

// Trả về true nếu đã xử lý yêu cầu.
async function handleAuth(req, res, reqUrl) {
  const route = `${req.method} ${reqUrl.pathname}`;
  const known = [
    "GET /api/auth/config",
    "GET /api/me",
    "POST /api/auth/google",
    "POST /api/auth/logout",
    "PUT /api/me/favorites",
  ];
  if (!known.includes(route)) return false;
  try {
    if (route === "GET /api/auth/config") {
      send(res, 200, { enabled: enabled(), googleClientId: enabled() ? GOOGLE_CLIENT_ID : "" });
      return true;
    }
    if (!enabled()) throw httpError(503, "Máy chủ chưa bật đăng nhập.");

    if (route === "POST /api/auth/google") {
      const body = await readJson(req);
      if (typeof body.credential !== "string" || body.credential.length > 4096) {
        throw httpError(400, "Thiếu thông tin đăng nhập Google.");
      }
      const info = await verifyGoogleToken(body.credential);
      const pg = await db();
      const { rows } = await pg.query(
        `INSERT INTO app_users (google_sub, email, name, picture)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (google_sub) DO UPDATE
           SET email = EXCLUDED.email, name = EXCLUDED.name, picture = EXCLUDED.picture,
               last_login_at = now()
         RETURNING id, email, name, picture, (created_at = last_login_at) AS created`,
        [info.sub, info.email, cleanText(info.name, 200), cleanText(info.picture, 500)]
      );
      const user = rows[0];
      const token = crypto.randomBytes(32).toString("base64url");
      await pg.query(
        `INSERT INTO app_sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, $3::timestamptz)`,
        [hashToken(token), user.id, new Date(Date.now() + SESSION_DAYS * 86400000).toISOString()]
      );
      await pg.query("DELETE FROM app_sessions WHERE expires_at < now()");
      send(
        res,
        200,
        { user: publicUser(user), created: user.created, favorites: await loadFavorites(user.id) },
        { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) }
      );
      return true;
    }

    if (route === "POST /api/auth/logout") {
      const token = cookies(req)[SESSION_COOKIE];
      if (token) {
        const pg = await db();
        await pg.query("DELETE FROM app_sessions WHERE token_hash = $1", [hashToken(token)]);
      }
      send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
      return true;
    }

    const user = await currentUser(req);
    if (route === "GET /api/me") {
      send(res, 200, user ? { user: publicUser(user), favorites: await loadFavorites(user.id) } : { user: null });
      return true;
    }
    if (!user) throw httpError(401, "Chưa đăng nhập.");

    if (route === "PUT /api/me/favorites") {
      const body = await readJson(req);
      const favorites = cleanFavorites(body.favorites);
      const pg = await db();
      await pg.query(
        `INSERT INTO app_user_data (user_id, favorites, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (user_id) DO UPDATE SET favorites = EXCLUDED.favorites, updated_at = now()`,
        [user.id, JSON.stringify(favorites)]
      );
      send(res, 200, { favorites });
      return true;
    }
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.log(`Lỗi tài khoản ${route}: ${error.code || ""} ${error.message}`);
    // Chỉ lộ mã lỗi (vd 42883, 28P01, ECONNREFUSED), không lộ chi tiết DB.
    const code = typeof error.code === "string" ? ` (mã ${error.code})` : "";
    send(res, status, {
      error: error.status ? error.message : `Lỗi cơ sở dữ liệu${code}.`,
    });
    return true;
  }
  return false;
}

module.exports = { handleAuth, enabled };
