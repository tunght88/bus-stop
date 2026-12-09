// Cảnh báo chuyến đi, chạy cả khi app ở nền (dịch vụ vị trí có thông báo cố định của Android):
// - "bus": báo khi xe tuyến X còn ≤ N phút tới điểm dừng (hỏi server mỗi ~20 giây).
// - "arrive": báo khi điện thoại còn cách điểm xuống ≤ ~400 m (đang ngồi trên xe).
// Module phải được nạp từ index.js để TaskManager biết tác vụ trước khi app dựng giao diện.
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import places from "../shared/public/places";
import { serverJson } from "./net";

const { metersBetween } = places;
const TASK = "bus-trip-watch";
const KEY = "bus-alerts";
const CHANNEL = "trip-alerts";
const BUS_CHECK_MS = 20000;
const EXPIRE_MS = 3 * 60 * 60 * 1000; // bỏ cảnh báo quá 3 giờ
export const ARRIVE_METERS = 400;

const lastBusCheck = new Map();
const listeners = new Set();
let checking = false;

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

export async function loadAlerts() {
  try {
    const list = JSON.parse((await AsyncStorage.getItem(KEY)) || "[]");
    return Array.isArray(list) ? list.filter((item) => Date.now() - item.created < EXPIRE_MS) : [];
  } catch {
    return [];
  }
}

async function saveAlerts(list) {
  await AsyncStorage.setItem(KEY, JSON.stringify(list));
  for (const fn of listeners) fn(list);
}

export function onAlerts(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function notify(title, body) {
  await Notifications.scheduleNotificationAsync({
    content: { title, body, sound: true, priority: Notifications.AndroidNotificationPriority.MAX },
    // Android: gửi ngay qua kênh riêng (âm thanh/rung mạnh).
    trigger: Platform.OS === "android" ? { channelId: CHANNEL } : null,
  });
}

function stopQuery(stop, route) {
  const parts = [];
  if (stop.id) parts.push(`stationId=${encodeURIComponent(stop.id)}`);
  if (Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))) {
    parts.push(`lat=${Number(stop.lat)}`, `lng=${Number(stop.lng)}`);
  }
  parts.push(`routes=${encodeURIComponent(route)}`);
  return parts.join("&");
}

// Xe tuyến này gần nhất tới điểm (giây), hoặc null.
async function nextBusSeconds(alert) {
  const data = await serverJson(`/api/arrivals?${stopQuery(alert.stop, alert.route)}`, 15000);
  const want = String(alert.route).toUpperCase();
  const times = (data?.dt || [])
    .filter((bus) => String(bus.Fleet || "").toUpperCase() === want)
    .map((bus) => Number(bus.TimeRemained))
    .filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

// Kiểm tra mọi cảnh báo; location: vị trí mới nhất (có thể null).
export async function checkAlerts(location) {
  if (checking) return;
  checking = true;
  try {
    let list = await loadAlerts();
    const done = new Set();
    for (const alert of list) {
      if (alert.kind === "arrive" && location) {
        const meters = metersBetween(location.latitude, location.longitude, Number(alert.stop.lat), Number(alert.stop.lng));
        if (meters <= (alert.meters || ARRIVE_METERS)) {
          await notify("Sắp tới điểm xuống", `Còn khoảng ${Math.round(meters)} m tới ${alert.stop.name}. Chuẩn bị xuống xe!`);
          done.add(alert.id);
        }
      }
      if (alert.kind === "bus") {
        if (Date.now() - (lastBusCheck.get(alert.id) || 0) < BUS_CHECK_MS) continue;
        lastBusCheck.set(alert.id, Date.now());
        const seconds = await nextBusSeconds(alert).catch(() => null);
        if (seconds != null && seconds <= alert.minutes * 60) {
          const left = seconds < 60 ? "sắp tới" : `còn khoảng ${Math.round(seconds / 60)} phút`;
          await notify(`Xe ${alert.route} ${left}`, `Tới ${alert.stop.name}. Ra điểm dừng thôi!`);
          done.add(alert.id);
        }
      }
    }
    if (done.size) {
      list = (await loadAlerts()).filter((item) => !done.has(item.id));
      await saveAlerts(list);
    }
    if (!list.length) await stopWatching();
  } finally {
    checking = false;
  }
}

TaskManager.defineTask(TASK, async ({ data, error }) => {
  if (error) return;
  const locations = data?.locations || [];
  const last = locations[locations.length - 1];
  await checkAlerts(last?.coords || null).catch(() => {});
});

async function stopWatching() {
  try {
    if (await Location.hasStartedLocationUpdatesAsync(TASK)) await Location.stopLocationUpdatesAsync(TASK);
  } catch {}
}

async function startWatching() {
  if (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false)) return;
  await Location.startLocationUpdatesAsync(TASK, {
    accuracy: Location.Accuracy.High,
    timeInterval: 10000,
    distanceInterval: 0,
    pausesUpdatesAutomatically: false,
    foregroundService: {
      notificationTitle: "Đang theo dõi chuyến xe",
      notificationBody: "Hanoi Bus Race sẽ báo khi xe sắp tới hoặc khi sắp tới điểm xuống.",
      notificationColor: "#F0B429",
      killServiceOnDestroy: false,
    },
  });
}

// Xin quyền thông báo + vị trí. Trả thông báo lỗi (chuỗi) hoặc "".
async function ensurePermissions() {
  await Notifications.setNotificationChannelAsync(CHANNEL, {
    name: "Cảnh báo chuyến xe",
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 400, 200, 400],
    sound: "default",
  }).catch(() => {});
  const notif = await Notifications.requestPermissionsAsync();
  if (!notif.granted) return "Chưa được phép gửi thông báo. Bật thông báo cho app trong Cài đặt.";
  const loc = await Location.requestForegroundPermissionsAsync();
  if (loc.status !== "granted") return "Chưa được phép dùng vị trí (cần để chạy nền).";
  return "";
}

// Thêm cảnh báo; trả "" nếu thành công, hoặc lời báo lỗi.
export async function addAlert(alert) {
  const problem = await ensurePermissions();
  if (problem) return problem;
  const entry = { ...alert, id: `${alert.kind}-${Date.now()}`, created: Date.now() };
  const list = (await loadAlerts()).filter(
    (item) => !(item.kind === entry.kind && sameAlertTarget(item, entry))
  );
  await saveAlerts([...list, entry]);
  try {
    await startWatching();
  } catch (error) {
    return `Không chạy nền được: ${error.message || error}`;
  }
  checkAlerts(null).catch(() => {});
  return "";
}

function sameAlertTarget(a, b) {
  const stopKey = (stop) => stop.id || `${stop.lat},${stop.lng}`;
  return stopKey(a.stop) === stopKey(b.stop) && String(a.route || "") === String(b.route || "");
}

export async function removeAlert(id) {
  const list = (await loadAlerts()).filter((item) => item.id !== id);
  await saveAlerts(list);
  if (!list.length) await stopWatching();
}

// Gọi khi app mở: còn cảnh báo thì bảo đảm dịch vụ nền đang chạy, hết thì tắt.
export async function resumeAlerts() {
  const list = await loadAlerts();
  await saveAlerts(list);
  if (list.length) await startWatching().catch(() => {});
  else await stopWatching();
  return list;
}

export function describeAlert(alert) {
  if (alert.kind === "bus") return `Xe ${alert.route} còn ≤ ${alert.minutes} phút tới ${alert.stop.name}`;
  return `Sắp tới ${alert.stop.name} (còn ~${alert.meters || ARRIVE_METERS} m)`;
}
