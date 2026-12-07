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

export function clock(date = new Date()) {
  return date.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
