export function formatSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 30) return "Đang tới";
  if (seconds < 60) return `${Math.round(seconds)} giây`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} phút`;
  const hours = Math.floor(minutes / 60);
  return `${hours} giờ ${minutes % 60} phút`;
}

export function formatMeters(value) {
  const meters = Number(value);
  if (!Number.isFinite(meters)) return "";
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

export function formatPlate(value) {
  const raw = String(value || "").trim();
  const compact = raw.replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  const match = /^(\d{2}[A-Z]{1,2})(\d{3})(\d{2})$/.exec(compact);
  return match ? `${match[1]}-${match[2]}.${match[3]}` : raw;
}

export function sortRoutes(list) {
  return [...list].sort((a, b) => String(a).localeCompare(String(b), "vi", { numeric: true }));
}

// Giờ xe tới (vd "~7:42"), từ số giây còn lại.
export function arriveAt(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value)) return "";
  const at = new Date(Date.now() + value * 1000);
  return `~${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
}

// Đi bộ 75 m/phút (~4,5 km/h).
export const WALK_M_PER_S = 1.25;

export function walkSeconds(meters) {
  return Number(meters) / WALK_M_PER_S;
}

export function formatWalk(meters) {
  const minutes = Math.max(1, Math.round(walkSeconds(meters) / 60));
  return `đi bộ ~${minutes} phút (${formatMeters(meters)})`;
}

// Có kịp ra điểm dừng trước khi xe tới không (đi bộ từ vị trí hiện tại).
// "ok": kịp, "hurry": phải đi nhanh (dư < 1 phút), "miss": không kịp.
export function catchState(busSeconds, walkMeters) {
  const bus = Number(busSeconds);
  if (!Number.isFinite(bus) || !Number.isFinite(walkMeters)) return "";
  const spare = bus - walkSeconds(walkMeters);
  if (spare < 0) return "miss";
  if (spare < 60) return "hurry";
  return "ok";
}

export const CATCH_TEXT = { ok: "Kịp", hurry: "Đi nhanh", miss: "Không kịp" };

export function clock(date = new Date()) {
  return date.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
