// Link vào thẳng một chức năng (deep link). Cùng đường dẫn với web:
//   https://bus-stop-idr3.onrender.com/stop/36?route=32   hoặc   hanoibus://stop/36?route=32
//   /stop?lat=21.01&lng=105.84&name=…   (trạm VinBus không có mã)
//   /map?stop=166&route=32 · /plan?from=36&to=21.03,105.78&toName=… · /search?q=… · /favorites · /arrivals
import { SERVER } from "./net";

export const SCHEME = "hanoibus";
export const WEB_BASE = SERVER.replace(/\/+$/, "");
const WEB_HOST = WEB_BASE.replace(/^https?:\/\//i, "").toLowerCase();

function decode(value) {
  try {
    return decodeURIComponent(String(value).replace(/\+/g, " "));
  } catch {
    return String(value);
  }
}

function query(text) {
  const out = {};
  for (const pair of String(text || "").split("&")) {
    if (!pair) continue;
    const at = pair.indexOf("=");
    const key = decode(at < 0 ? pair : pair.slice(0, at));
    out[key] = at < 0 ? "" : decode(pair.slice(at + 1));
  }
  return out;
}

const routeCode = (value) => {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{1,10}$/.test(code) ? code : "";
};

// "36" → { id }; "21.01,105.84" → { lat, lng }; tên đi kèm nếu có.
function place(value, name) {
  const text = String(value || "").trim();
  if (/^\d{1,8}$/.test(text)) return { id: text, name: name || "" };
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(text);
  if (match) {
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (lat > 20.3 && lat < 21.6 && lng > 105.2 && lng < 106.3) return { lat, lng, name: name || "Điểm đã chọn" };
  }
  return null;
}

// URL → { screen, ... } hoặc null nếu không phải link của app.
export function parseLink(url) {
  const text = String(url || "");
  let rest = "";
  if (text.startsWith(`${SCHEME}://`)) rest = text.slice(SCHEME.length + 3);
  else {
    const match = /^https?:\/\/([^/?#]+)(.*)$/i.exec(text);
    if (!match || match[1].toLowerCase() !== WEB_HOST) return null;
    rest = match[2];
  }
  rest = rest.replace(/#.*$/, "").replace(/^\/+/, "");
  const qAt = rest.indexOf("?");
  const params = query(qAt < 0 ? "" : rest.slice(qAt + 1));
  const parts = (qAt < 0 ? rest : rest.slice(0, qAt)).split("/").filter(Boolean).map(decode);
  const [head = "", arg = ""] = parts;
  // route=32 hoặc route=32,41 (nhiều tuyến).
  const routes = [...new Set(String(params.route || "").split(",").map(routeCode).filter(Boolean))].slice(0, 20);
  switch (head.toLowerCase()) {
    case "":
    case "arrivals":
      return { screen: "arrivals" };
    case "stop": {
      const target = arg ? place(arg, params.name) : place(`${params.lat},${params.lng}`, params.name);
      return target ? { screen: "stop", stop: target, routes } : { screen: "arrivals" };
    }
    case "map":
      return { screen: "map", routes, stop: params.stop ? place(params.stop, params.name) : null };
    case "plan":
      return {
        screen: "plan",
        from: params.from ? place(params.from, params.fromName) : null,
        to: params.to ? place(params.to, params.toName) : null,
      };
    case "search":
      return { screen: "search", q: String(params.q || "").slice(0, 80) };
    case "favorites":
      return { screen: "favorites" };
    default:
      return null;
  }
}

const enc = encodeURIComponent;

// Mã tuyến chỉ có chữ và số: để nguyên dấu phẩy cho link dễ đọc (route=32,41).
const routeQuery = (routes) => (Array.isArray(routes) ? routes : String(routes || "").split(",")).filter(Boolean).map(enc).join(",");

// Link chia sẻ (https: mở app nếu đã cài, không thì mở web).
export function stopLink(stop, routes = []) {
  const list = routeQuery(routes);
  if (stop?.id) return `${WEB_BASE}/stop/${enc(stop.id)}${list ? `?route=${list}` : ""}`;
  const coords = `lat=${stop.lat}&lng=${stop.lng}&name=${enc(stop.name || "")}`;
  return `${WEB_BASE}/stop?${coords}${list ? `&route=${list}` : ""}`;
}

// Bản đồ ở một điểm, chỉ hiện các tuyến đã chọn (rỗng = tất cả).
export function mapLink(stop, routes = []) {
  const parts = [];
  if (stop?.id) parts.push(`stop=${enc(stop.id)}`);
  else if (Number.isFinite(Number(stop?.lat))) parts.push(`stop=${stop.lat},${stop.lng}`, `name=${enc(stop.name || "")}`);
  const list = routeQuery(routes);
  if (list) parts.push(`route=${list}`);
  return `${WEB_BASE}/map${parts.length ? `?${parts.join("&")}` : ""}`;
}
