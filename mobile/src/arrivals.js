// Lấy giờ xe tới một điểm: hỏi server trước (nhanh, server có sẵn dữ liệu), lỗi mới tự hỏi nguồn.
import { live } from "./data";
import { serverJson } from "./net";

const SERVER_MS = 12000;

export function arrivalParams(stop, routes = stop.routes || []) {
  const parts = [];
  if (stop.id) parts.push(`stationId=${encodeURIComponent(stop.id)}`);
  if (Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))) {
    parts.push(`lat=${Number(stop.lat)}`, `lng=${Number(stop.lng)}`);
  }
  const codes = routes.map((code) => String(code).trim().toUpperCase()).filter(Boolean).slice(0, 30);
  if (codes.length) parts.push(`routes=${encodeURIComponent(codes.join(","))}`);
  return parts.join("&");
}

export async function fetchArrivals(stop, routes) {
  try {
    const result = await serverJson(`/api/arrivals?${arrivalParams(stop, routes)}`, SERVER_MS);
    if (!Array.isArray(result?.dt)) throw new Error("bad");
    return result;
  } catch {
    return live.mergedArrivals(stop.id || "", stop.lat, stop.lng, routes || stop.routes || []);
  }
}
