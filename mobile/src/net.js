// Gọi thẳng timbus.vn và VinBus từ điện thoại (mỗi máy một IP, đỡ bị VinBus giới hạn tần suất).
import aesjs from "aes-js";

export const SERVER = "https://bus-stop-idr3.onrender.com";
const TIMBUS = "http://timbus.vn";
const VINBUS = "https://vbservice-api.vinbus.vn";
// Khóa chung của trang maps.vinbus.vn (không phải khóa riêng của app).
const VINBUS_KEY = aesjs.utils.utf8.toBytes("ViNbus2o21#K3(y)th3BUSNiElectric");

let vinbusPauseUntil = 0;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchText(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

function decryptVinbus(payload) {
  const hex = String(payload).trim().replace(/^"|"$/g, "");
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length <= 32) throw new Error("Dữ liệu VinBus không hợp lệ.");
  const bytes = aesjs.utils.hex.toBytes(hex);
  const cbc = new aesjs.ModeOfOperation.cbc(VINBUS_KEY, bytes.slice(0, 16));
  const plain = aesjs.padding.pkcs7.strip(cbc.decrypt(bytes.slice(16)));
  return JSON.parse(aesjs.utils.utf8.fromBytes(plain));
}

async function vinbusFetch(pathname, options = {}) {
  const wait = Math.max(0, vinbusPauseUntil - Date.now());
  if (wait) await delay(wait);
  let res;
  try {
    res = await fetchText(`${VINBUS}${pathname}`, {
      ...options,
      headers: {
        Accept: "application/json",
        Origin: "https://maps.vinbus.vn",
        Referer: "https://maps.vinbus.vn/",
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new Error("Không kết nối được VinBus.");
  }
  const text = String(res.text || "").trim();
  if (res.status === 429 || text.includes("Too many requests") || text.includes('"code":429')) {
    vinbusPauseUntil = Math.max(vinbusPauseUntil, Date.now() + 2000);
    throw new Error("VinBus đang giới hạn tần suất.");
  }
  try {
    return decryptVinbus(text);
  } catch {
    throw new Error("Không đọc được dữ liệu VinBus.");
  }
}

export function vinbusGet(pathname) {
  return vinbusFetch(pathname);
}

export function vinbusPost(pathname, fields) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, String(value));
  return vinbusFetch(pathname, { method: "POST", body });
}

export async function timbusPost(pathname, formBody) {
  try {
    return await fetchText(`${TIMBUS}${pathname}`, {
      method: "POST",
      body: formBody,
      headers: {
        Accept: "application/json, text/javascript, */*; q=0.01",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: TIMBUS,
        Referer: `${TIMBUS}/`,
        "X-Requested-With": "XMLHttpRequest",
      },
    }, 20000);
  } catch {
    throw new Error("Không kết nối được timbus.vn.");
  }
}

export async function serverJson(pathname, timeoutMs = 90000) {
  const res = await fetchText(`${SERVER}${pathname}`, { headers: { Accept: "application/json" } }, timeoutMs);
  if (res.status !== 200) {
    let message = `Máy chủ trả lỗi ${res.status}.`;
    try {
      message = JSON.parse(res.text).error || message;
    } catch {}
    throw new Error(message);
  }
  return JSON.parse(res.text);
}
