// Các chuyến đã tìm đường (lưu trên máy): { from: điểm | null (vị trí của tôi), to: điểm, at }.
import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY = "plan-history";
const MAX = 8;

function place(value) {
  if (!value || value.here) return null;
  const lat = Number(value.lat);
  const lng = Number(value.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !value.name) return null;
  return { id: value.id ? String(value.id) : "", name: String(value.name).slice(0, 120), lat, lng };
}

export function samePlace(a, b) {
  if (!a || !b) return !a && !b;
  if (a.id && b.id) return a.id === b.id;
  return a.name === b.name && Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lng - b.lng) < 1e-5;
}

export async function loadPlanHistory() {
  try {
    const rows = JSON.parse((await AsyncStorage.getItem(KEY)) || "[]");
    return Array.isArray(rows) ? rows.filter((row) => place(row?.to)).slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export async function savePlanTrip(from, to) {
  const trip = { from: place(from), to: place(to), at: Date.now() };
  const list = await loadPlanHistory();
  if (!trip.to) return list;
  const next = [trip, ...list.filter((row) => !(samePlace(row.from, trip.from) && samePlace(row.to, trip.to)))].slice(0, MAX);
  await AsyncStorage.setItem(KEY, JSON.stringify(next)).catch(() => {});
  return next;
}

export async function clearPlanHistory() {
  await AsyncStorage.removeItem(KEY).catch(() => {});
  return [];
}

// Các điểm khác nhau trong lịch sử (điểm đến trước), để gợi ý khi ô chọn điểm còn trống.
export function recentPlaces(history, limit = 6) {
  const out = [];
  for (const trip of history) {
    for (const item of [trip.to, trip.from]) {
      if (item && !out.some((known) => samePlace(known, item))) out.push(item);
    }
  }
  return out.slice(0, limit);
}
