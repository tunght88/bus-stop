const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { handleAuth } = require("./auth.js");
const { stored } = require("./store.js");

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_DIR = path.join(__dirname, "public");
const TIMBUS = "timbus.vn";
const VINBUS = "https://vbservice-api.vinbus.vn";
const VINBUS_REGION = "hn";
const VINBUS_KEY = Buffer.from("ViNbus2o21#K3(y)th3BUSNiElectric", "utf8");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

let cachedProxy;

function windowsProxy() {
  if (process.platform !== "win32") return null;
  try {
    const enable = execFileSync(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "/v",
        "ProxyEnable",
      ],
      { encoding: "utf8" }
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(enable);
    if (!enabled || parseInt(enabled[1], 16) !== 1) return null;

    const server = execFileSync(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "/v",
        "ProxyServer",
      ],
      { encoding: "utf8" }
    );
    const match = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(server);
    if (!match) return null;
    let raw = match[1];
    if (raw.includes("=")) {
      const map = Object.fromEntries(
        raw.split(";").map((part) => {
          const [key, value] = part.split("=");
          return [key.toLowerCase(), value];
        })
      );
      raw = map.http || map.https;
    }
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
    return new URL(raw);
  } catch {
    return null;
  }
}

function getProxy() {
  if (cachedProxy !== undefined) return cachedProxy;
  const fromEnv = process.env.HTTP_PROXY || process.env.http_proxy;
  if (fromEnv) {
    cachedProxy = new URL(fromEnv);
    return cachedProxy;
  }
  cachedProxy = windowsProxy();
  return cachedProxy;
}

function timbusPost(pathname, formBody) {
  const body = Buffer.from(formBody, "utf8");
  const proxy = getProxy();
  const headers = {
    Accept: "application/json, text/javascript, */*; q=0.01",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "Content-Length": body.length,
    Host: TIMBUS,
    Origin: `http://${TIMBUS}`,
    Referer: `http://${TIMBUS}/`,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
  };

  const options = proxy
    ? {
        hostname: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: "POST",
        path: `http://${TIMBUS}${pathname}`,
        headers,
        timeout: 20000,
      }
    : {
        hostname: TIMBUS,
        port: 80,
        method: "POST",
        path: pathname,
        headers,
        timeout: 20000,
      };

  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode || 502,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("Hết thời gian chờ timbus.vn"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function decryptVinbus(payload) {
  const hex = String(payload).trim().replace(/^"|"$/g, "");
  const buf = Buffer.from(hex, "hex");
  if (buf.length <= 16) throw new Error("Dữ liệu VinBus không hợp lệ.");
  const decipher = crypto.createDecipheriv("aes-256-cbc", VINBUS_KEY, buf.subarray(0, 16));
  const text = Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString("utf8");
  return JSON.parse(text);
}

let vinbusPauseUntil = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function vinbusGet(pathname) {
  const wait = Math.max(0, vinbusPauseUntil - Date.now());
  return delay(wait).then(() => vinbusFetch(pathname));
}

function readBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) {
        res.destroy();
        reject(new Error("Không kết nối được VinBus."));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", () => reject(new Error("Không kết nối được VinBus.")));
  });
}

// Gửi các trường dạng multipart/form-data (giống FormData của trang maps.vinbus.vn).
function vinbusPost(pathname, fields) {
  const boundary = `----busstop${crypto.randomBytes(8).toString("hex")}`;
  const parts = Object.entries(fields).map(
    ([name, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  );
  const body = Buffer.from(`${parts.join("")}--${boundary}--\r\n`, "utf8");
  const send = {
    method: "POST",
    body,
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": body.length,
    },
  };
  const wait = Math.max(0, vinbusPauseUntil - Date.now());
  return delay(wait).then(() => vinbusFetch(pathname, send));
}

function vinbusRequest(target, socket, send = {}) {
  const headers = {
    Accept: "application/json",
    Host: target.host,
    Origin: "https://maps.vinbus.vn",
    Referer: "https://maps.vinbus.vn/",
    ...(send.headers || {}),
  };
  const options = {
    hostname: target.hostname,
    port: 443,
    path: `${target.pathname}${target.search}`,
    method: send.method || "GET",
    headers,
    timeout: 25000,
  };
  if (socket) {
    options.socket = socket;
    options.agent = false;
  }
  return https.request(options);
}

function vinbusFetch(pathname, send = {}) {
  const target = new URL(`${VINBUS}${pathname}`);
  const proxy = getProxy();
  return new Promise((resolve, reject) => {
    const done = (error, raw) => {
      if (error) {
        reject(error);
        return;
      }
      const text = String(raw || "").trim();
      if (text.includes("Too many requests") || text.includes('"code":429')) {
        vinbusPauseUntil = Math.max(vinbusPauseUntil, Date.now() + 2000);
        reject(new Error("VinBus đang giới hạn tần suất."));
        return;
      }
      try {
        resolve(decryptVinbus(text));
      } catch {
        reject(new Error("Không đọc được lộ trình VinBus."));
      }
    };

    const onResponse = (res) => {
      readBody(res).then((raw) => done(null, raw), done);
    };

    if (!proxy) {
      const req = vinbusRequest(target, null, send);
      req.on("timeout", () => req.destroy(new Error("Không kết nối được VinBus.")));
      req.on("error", () => done(new Error("Không kết nối được VinBus.")));
      req.on("response", onResponse);
      req.end(send.body);
      return;
    }

    const connect = http.request({
      hostname: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: `${target.hostname}:443`,
      timeout: 25000,
    });
    connect.on("timeout", () => connect.destroy(new Error("Không kết nối được VinBus.")));
    connect.on("error", () => done(new Error("Không kết nối được VinBus.")));
    connect.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error("Không kết nối được VinBus."));
        return;
      }
      const req = vinbusRequest(target, socket, send);
      req.on("timeout", () => req.destroy(new Error("Không kết nối được VinBus.")));
      req.on("error", () => done(new Error("Không kết nối được VinBus.")));
      req.on("response", onResponse);
      req.end(send.body);
    });
    connect.end();
  });
}

// Dữ liệu cố định (tuyến, lộ trình, điểm gộp) lưu trong RAM + DB (store.js),
// quá 1 giờ thì lấy lại ở nền; khởi động lại thì đọc từ DB.

function hanoiRouteList(opts) {
  return stored("vinbus-routes", VINBUS_REGION, async () => {
    const rows = await vinbusGet(`/client/route/list?regionCode=${VINBUS_REGION}`);
    if (!Array.isArray(rows)) throw new Error("Danh sách tuyến VinBus không hợp lệ.");
    return rows;
  }, opts);
}

async function findVinbusRoute(code) {
  const rows = await hanoiRouteList();
  return rows.find((row) => String(row.routeNo || "").toUpperCase() === code.toUpperCase()) || null;
}

const {
  MERGE_METERS,
  metersBetween,
  fold,
  isVinbusRoute,
  samePlace,
  clusterPlaces,
  groupPlaces,
} = require("./public/places.js");

function stationRow(row, lat, lng) {
  const routes = Array.isArray(row.arrRouteNo) ? row.arrRouteNo.map(String) : [];
  const place = {
    name: row.stationName || "",
    address: row.stationAddress || "",
    lat: Number(row.lat),
    lng: Number(row.lng),
    stationId: row.stationId,
    cityId: row.referCityStationId ? String(row.referCityStationId) : "",
    routes,
    kind: routes.length && routes.every(isVinbusRoute) ? "vinbus" : "city",
  };
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    place.meters = Math.round(metersBetween(lat, lng, place.lat, place.lng));
  }
  return place;
}

async function nearbyPlaces(lat, lng) {
  const rows = await vinbusGet(
    `/client/station/near?lat=${lat}&lng=${lng}&r=${MERGE_METERS + 50}&regionCode=${VINBUS_REGION}`
  );
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => stationRow(row, lat, lng))
    .filter((place) => Number.isFinite(place.meters) && place.meters <= MERGE_METERS)
    .sort((a, b) => a.meters - b.meters);
}

// ---- Gộp điểm: điểm dừng timbus là chuẩn, trạm VinBus gắn vào điểm timbus ----
// VinBus đặt trạm lệch, trùng nhau; nên mỗi trạm VinBus được gắn vào điểm timbus theo
// referCityStationId, nếu không có thì vào điểm timbus gần nhất trong ATTACH_METERS.
// Trạm VinBus không gần điểm timbus nào mới đứng riêng (gộp với nhau theo quy tắc cũ).
const TILE_DEG = 0.01;
const ATTACH_METERS = 70;
let catalogLast = null;

function tileKey(lat, lng) {
  return `${Math.floor(lat / TILE_DEG)}_${Math.floor(lng / TILE_DEG)}`;
}

function buildCatalog(stopList, fleets) {
  const stops = new Map();
  const grid = new Map();
  for (const stop of stopList) {
    stops.set(stop.id, stop);
    const key = tileKey(stop.lat, stop.lng);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(stop);
  }
  return { stops, grid, fleets };
}

const catalogCodec = {
  encode: (catalog) => ({ fleets: catalog.fleets, stops: [...catalog.stops.values()] }),
  decode: (raw) => {
    if (!raw || !Array.isArray(raw.stops) || !raw.stops.length) throw new Error("danh mục rỗng");
    return buildCatalog(raw.stops, raw.fleets);
  },
};

// Danh mục mọi điểm dừng timbus, dựng từ danh sách trạm của từng tuyến.
function timbusCatalog(opts = {}) {
  const job = stored("timbus-catalog", "all", async () => {
    const list = await timbusSearchJson("act=searchfull&typ=1&key=");
    const fleets = (Array.isArray(list?.dt?.Data) ? list.dt.Data : []).filter((row) => row.ObjectType === 1);
    if (!fleets.length) throw new Error("Không lấy được danh sách tuyến timbus.");
    const details = await pooled(fleets, 6, (fleet) =>
      timbusSearchJson(`act=fleetdetail&fid=${Number(fleet.ObjectID)}`).catch(() => null)
    );
    const stops = new Map();
    let loaded = 0;
    details.forEach((detail, index) => {
      if (!detail?.st || !detail.dt) return;
      loaded += 1;
      const code = String(fleets[index].FleedCode || "").toUpperCase();
      for (const side of [detail.dt.Go, detail.dt.Re]) {
        for (const row of Array.isArray(side?.Station) ? side.Station : []) {
          const lat = Number(row.Geo?.Lat);
          const lng = Number(row.Geo?.Lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
          const id = String(row.ObjectID);
          let stop = stops.get(id);
          if (!stop) {
            stop = { id, name: String(row.Name || "").trim(), lat, lng, routes: new Set() };
            stops.set(id, stop);
          }
          for (const route of String(row.FleetOver || "").split(",")) {
            if (route.trim()) stop.routes.add(route.trim().toUpperCase());
          }
          if (code) stop.routes.add(code);
        }
      }
    });
    if (loaded < fleets.length / 2) throw new Error("Không đọc đủ lộ trình timbus.");
    const stopList = [...stops.values()].map((stop) => ({ ...stop, routes: [...stop.routes] }));
    return buildCatalog(stopList, fleets.length);
  }, { ...catalogCodec, ...opts });
  job.then((catalog) => {
    catalogLast = catalog;
  }, () => {});
  return job;
}

// Đợi danh mục tối đa waitMs; chưa xong thì dùng bản gần nhất (có thể null).
async function catalogNow(waitMs = 8000) {
  try {
    return await Promise.race([timbusCatalog(), delay(waitMs).then(() => catalogLast)]);
  } catch {
    return catalogLast;
  }
}

function nearestTimbus(catalog, lat, lng, maxMeters) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const row = Math.floor(lat / TILE_DEG);
  const col = Math.floor(lng / TILE_DEG);
  let best = null;
  let bestMeters = maxMeters;
  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      for (const stop of catalog.grid.get(`${row + dr}_${col + dc}`) || []) {
        const meters = metersBetween(lat, lng, stop.lat, stop.lng);
        if (meters <= bestMeters) {
          best = stop;
          bestMeters = meters;
        }
      }
    }
  }
  return best;
}

function attachTarget(catalog, station) {
  if (station.cityId && catalog.stops.has(station.cityId)) return catalog.stops.get(station.cityId);
  return nearestTimbus(catalog, station.lat, station.lng, ATTACH_METERS);
}

function timbusPlace(stop) {
  return {
    name: stop.name,
    address: "",
    lat: stop.lat,
    lng: stop.lng,
    stationId: "",
    cityId: stop.id,
    routes: stop.routes,
    kind: stop.routes.length && stop.routes.every(isVinbusRoute) ? "vinbus" : "city",
    source: "timbus",
  };
}

function groupShape(anchor, members) {
  const places = [anchor, ...members];
  return {
    id: anchor.cityId || "",
    name: anchor.name,
    address: anchor.address || "",
    lat: Number(anchor.lat),
    lng: Number(anchor.lng),
    routes: [...new Set(places.flatMap((place) => place.routes || []))],
    places,
  };
}

async function vinbusAround(lat, lng, meters) {
  const rows = await vinbusGet(
    `/client/station/near?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}&r=${Math.round(meters)}&regionCode=${VINBUS_REGION}`
  );
  return Array.isArray(rows) ? rows.map((row) => stationRow(row)) : [];
}

// Điểm dừng đã gộp trong một ô 0,01° (~1,1 km) để vẽ lên bản đồ.
async function tileGroups(row, col) {
  const south = row * TILE_DEG;
  const west = col * TILE_DEG;
  const inTile = (place) =>
    place.lat >= south && place.lat < south + TILE_DEG && place.lng >= west && place.lng < west + TILE_DEG;
  const catalog = await catalogNow();
  if (!catalog) {
    // Chưa có danh mục timbus: tạm gộp trạm VinBus với nhau, không giữ lại.
    const stations = await vinbusAround(south + TILE_DEG / 2, west + TILE_DEG / 2, 800);
    return { groups: groupPlaces(stations.filter(inTile)), partial: true };
  }
  const timbusOnly = () => ({
    groups: (catalog.grid.get(`${row}_${col}`) || []).map((stop) => groupShape(timbusPlace(stop), [])),
    partial: true,
  });
  return stored("tile", `${row}_${col}`, async () => {
    // Bán kính 900 m quanh tâm ô: phủ cả ô và lề ~150 m để bắt trạm VinBus lệch sang ô bên.
    const stations = await vinbusAround(south + TILE_DEG / 2, west + TILE_DEG / 2, 900);
    const groups = new Map();
    for (const stop of catalog.grid.get(`${row}_${col}`) || []) {
      groups.set(stop.id, { anchor: timbusPlace(stop), members: [] });
    }
    const loose = [];
    for (const station of stations) {
      const target = attachTarget(catalog, station);
      if (target) {
        groups.get(target.id)?.members.push(station);
        continue;
      }
      if (inTile(station)) loose.push(station);
    }
    const out = [...groups.values()].map(({ anchor, members }) => groupShape(anchor, members));
    for (const group of groupPlaces(loose)) out.push(group);
    return { groups: out };
  }).catch(timbusOnly);
}

// Các trạm gộp vào điểm đang chọn: điểm timbus + trạm VinBus gắn vào nó.
async function stopPlaces(stationId, lat, lng) {
  const catalog = await catalogNow();
  const id = /^\d+$/.test(String(stationId || "")) ? String(stationId) : "";
  if (!catalog) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    return clusterPlaces(await nearbyPlaces(lat, lng), id);
  }
  const anchor = (id && catalog.stops.get(id)) || nearestTimbus(catalog, lat, lng, 20);
  if (!anchor) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    return clusterPlaces(await nearbyPlaces(lat, lng), id);
  }
  // VinBus lỗi thì vẫn trả điểm timbus (không giữ lại để lần sau hỏi lại VinBus).
  return stored("places", anchor.id, async () => {
    const stations = await vinbusAround(anchor.lat, anchor.lng, ATTACH_METERS + 150);
    const members = stations.filter((station) => attachTarget(catalog, station)?.id === anchor.id);
    return [timbusPlace(anchor), ...members];
  }).catch(() => Object.assign([timbusPlace(anchor)], { partial: true }));
}

async function timbusArrivals(stationId) {
  const upstream = await timbusPost(
    "/Engine/Business/Vehicle/action.ashx",
    `act=partremained&State=true&StationID=${stationId}&FleetOver=`
  );
  const data = JSON.parse(upstream.text);
  return Array.isArray(data?.dt) ? data.dt : [];
}

function scheduledPlate(value) {
  const compact = String(value || "")
    .replace(/[^0-9A-Za-z]/g, "")
    .toUpperCase();
  return !/^\d{2}[A-Z]{1,2}\d{4,5}$/.test(compact);
}

async function vinbusArrivals(stationId) {
  const rows = await vinbusGet(
    `/client/station/estimate_bus_to_station?regionCode=${VINBUS_REGION}&stationId=${stationId}&group=1&isInternalStation=0`
  );
  if (!Array.isArray(rows)) return [];
  const buses = [];
  for (const route of rows) {
    const list = Array.isArray(route.list) ? route.list : [];
    for (const vehicle of list) {
      const seconds = Number(vehicle.time);
      if (!Number.isFinite(seconds)) continue;
      const rawPlate = vehicle.busId || vehicle.vehicleNumber || "";
      const directionId = Number.isFinite(Number(vehicle.direction))
        ? Number(vehicle.direction)
        : Number(route.direction);
      buses.push({
        BienKiemSoat: scheduledPlate(rawPlate) ? "Dự kiến" : String(rawPlate).trim(),
        Fleet: String(route.routeNo || ""),
        FleetCode: route.routeName || String(route.routeNo || ""),
        PartRemained: Number.isFinite(Number(vehicle.distance))
          ? Math.round(Number(vehicle.distance))
          : null,
        TimeRemained: Math.round(seconds),
        Speed: Number(vehicle.speed) > 0 ? Math.round(Number(vehicle.speed)) : 0,
        directionId: Number.isFinite(directionId) ? directionId : null,
      });
    }
  }
  return buses;
}

function dedupeBuses(buses) {
  const kept = new Map();
  for (const bus of buses) {
    const plate = String(bus.BienKiemSoat || "")
      .replace(/[^0-9A-Za-z]/g, "")
      .toUpperCase();
    const key = plate
      ? `${bus.Fleet}|${plate}`
      : `${bus.Fleet}|~${Math.round(Number(bus.TimeRemained) / 60)}`;
    const previous = kept.get(key);
    if (!previous) {
      kept.set(key, bus);
      continue;
    }
    const previousPlate = String(previous.BienKiemSoat || "").length;
    const nextPlate = String(bus.BienKiemSoat || "").length;
    if (nextPlate > previousPlate || (nextPlate === previousPlate && Number(bus.TimeRemained) < Number(previous.TimeRemained))) {
      kept.set(key, bus);
    }
  }
  const merged = [...kept.values()];
  const liveFleets = new Set(
    merged.filter((bus) => !scheduledPlate(bus.BienKiemSoat)).map((bus) => bus.Fleet)
  );
  return merged
    .filter((bus) => !(scheduledPlate(bus.BienKiemSoat) && liveFleets.has(bus.Fleet)))
    .sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
}

function anchorIndex(stops, lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return -1;
  let best = -1;
  let bestMeters = 120;
  stops.forEach((stop, index) => {
    const meters = metersBetween(lat, lng, Number(stop.lat), Number(stop.lng));
    if (Number.isFinite(meters) && meters < bestMeters) {
      best = index;
      bestMeters = meters;
    }
  });
  return best;
}

function queryPlan(stops, here) {
  const ids = [];
  if (!stops.length) return ids;
  if (here >= 0) {
    for (const stop of stops.slice(here)) ids.push(Number(stop.stationId));
  } else {
    for (const part of [0, 0.35, 0.7, 1]) {
      const index = Math.min(stops.length - 1, Math.round((stops.length - 1) * part));
      ids.push(Number(stops[index].stationId));
    }
  }
  return ids.filter((id) => Number.isFinite(id));
}

// Một lần hỏi VinBus cho mọi trạm của tuyến (cả hai chiều): ra toàn bộ xe đang chạy.
const liveCache = new Map();
const LIVE_TTL = 10000;

function routeLive(detail, routeId) {
  const key = String(routeId);
  const hit = liveCache.get(key);
  if (hit && Date.now() - hit.at < LIVE_TTL) return hit.value;
  const ids = [
    ...new Set(
      (Array.isArray(detail?.stations) ? detail.stations : [])
        .map((stop) => Number(stop.stationId))
        .filter((id) => Number.isFinite(id))
    ),
  ];
  if (!ids.length) return Promise.reject(new Error("Tuyến chưa có danh sách trạm."));
  const value = vinbusPost("/client/station/estimate_bus_to_station_multi", {
    regionCode: VINBUS_REGION,
    data: ids.map((id) => `${id}:${routeId}`).join("|"),
  }).then((rows) => {
    if (!Array.isArray(rows)) throw new Error("Không đọc được xe VinBus.");
    return rows;
  });
  liveCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (liveCache.get(key)?.value === value) liveCache.delete(key);
  });
  return value;
}

async function routeVehicles(detail, code, lat, lng, routeId) {
  const stations = Array.isArray(detail.stations) ? detail.stations : [];
  const wanted = code.toUpperCase();
  const directions = [0, 1].map((direction) => {
    const stops = stations
      .filter((stop) => stop.stationDirection === direction)
      .sort((a, b) => a.stationOrder - b.stationOrder);
    const here = anchorIndex(stops, lat, lng);
    const hereMeters =
      here >= 0 ? metersBetween(lat, lng, Number(stops[here].lat), Number(stops[here].lng)) : Infinity;
    return { direction, stops, here, hereMeters };
  });
  // Một trạm có thể nằm ở cả hai chiều (bến đầu/cuối chung).
  const placesOf = new Map();
  for (const dir of directions) {
    dir.stops.forEach((stop, index) => {
      const id = Number(stop.stationId);
      if (!placesOf.has(id)) placesOf.set(id, []);
      placesOf.get(id).push({ index, direction: dir.direction });
    });
  }
  const placeOn = (id, direction) =>
    (placesOf.get(Number(id)) || []).find((place) => place.direction === direction) || null;
  const sightings = new Map();
  const queried = new Set();
  const ourRoute = (route) =>
    (routeId != null && String(route.routeId) === String(routeId)) ||
    String(route.routeNo || "").toUpperCase() === wanted;

  function absorb(rows, queriedId) {
    const places = placesOf.get(Number(queriedId));
    if (!places || !Array.isArray(rows)) return;
    for (const route of rows) {
      if (!ourRoute(route)) continue;
      const routeDir = Number(route.direction);
      const list = Array.isArray(route.list) ? route.list : [];
      for (const vehicle of list) {
        const rawPlate = vehicle.busId || vehicle.vehicleNumber || "";
        if (vehicle.type === 1 || scheduledPlate(rawPlate)) continue;
        const vehicleDir = Number.isFinite(Number(vehicle.direction))
          ? Number(vehicle.direction)
          : routeDir;
        const place = Number.isFinite(vehicleDir)
          ? places.find((item) => item.direction === vehicleDir)
          : places.length === 1
            ? places[0]
            : null;
        if (!place) continue;
        const plate = String(rawPlate).trim();
        const key = `${place.direction}|${plate.replace(/[^0-9A-Za-z]/g, "").toUpperCase()}`;
        if (key.endsWith("|")) continue;
        const rowsForBus = sightings.get(key) || [];
        rowsForBus.push({
          plate,
          name: route.routeName || detail.routeName || code,
          routeId: route.routeId ?? routeId,
          directionId: place.direction,
          queriedId: Number(queriedId),
          index: place.index,
          nextId: Number(vehicle.nextStationId),
          currentId: Number(vehicle.currentStationId),
          meters: Number.isFinite(Number(vehicle.distance)) ? Math.round(Number(vehicle.distance)) : null,
          seconds: Number.isFinite(Number(vehicle.time)) ? Math.round(Number(vehicle.time)) : null,
        });
        sightings.set(key, rowsForBus);
      }
    }
  }

  async function pull(ids) {
    const pending = [...new Set(ids.map(Number))].filter((id) => Number.isFinite(id) && !queried.has(id));
    pending.forEach((id) => queried.add(id));
    const batches = await pooled(pending, 4, (id) =>
      stationEstimates(id)
        .then((rows) => ({ id, rows }))
        .catch(() => ({ id, rows: [] }))
    );
    for (const batch of batches) absorb(batch.rows, batch.id);
  }

  let live = null;
  if (routeId != null) live = await routeLive(detail, routeId).catch(() => null);
  if (live) {
    for (const station of live) {
      queried.add(Number(station.stationId));
      absorb(station.list, station.stationId);
    }
  } else {
    // Dự phòng: hỏi từng trạm như trước.
    await pull(directions.flatMap((dir) => queryPlan(dir.stops, dir.here)));
    const followUps = [];
    for (const rows of sightings.values()) {
      const dir = directions.find((item) => item.direction === rows[0].directionId);
      const here = dir ? dir.here : -1;
      if (here < 0 || rows.some((row) => row.index === here)) continue;
      const nextId = rows.find((row) => Number.isFinite(row.nextId))?.nextId;
      const next = placeOn(nextId, rows[0].directionId);
      if (next && next.index > here) followUps.push(nextId);
    }
    if (followUps.length) await pull(followUps);
  }

  const buses = [];
  for (const rows of sightings.values()) {
    const sample = rows[0];
    const dir = directions.find((item) => item.direction === sample.directionId);
    const here = dir ? dir.here : -1;
    const atHere = here >= 0 && rows.some((row) => row.index === here);
    const nextId = rows.find((row) => Number.isFinite(row.nextId))?.nextId;
    const nextOnRoute = Number.isFinite(nextId) ? placeOn(nextId, sample.directionId) : null;
    let stationId = null;
    let meters = null;
    let seconds = null;
    let passed = false;
    const exact = (id) => rows.find((row) => row.queriedId === id && Number.isFinite(row.meters));

    if (here >= 0 && !atHere) {
      passed = true;
      if (nextOnRoute && nextOnRoute.index > here) {
        stationId = nextId;
        const hit = exact(nextId);
        if (hit) {
          meters = hit.meters;
          seconds = hit.seconds;
        }
      } else {
        const after = rows.filter((row) => row.index > here && Number.isFinite(row.meters));
        after.sort((a, b) => a.meters - b.meters || a.index - b.index);
        if (after.length) {
          stationId = after[0].queriedId;
          meters = after[0].meters;
          seconds = after[0].seconds;
        }
      }
    } else if (nextOnRoute && (here < 0 || nextOnRoute.index <= here)) {
      stationId = nextId;
      const hit = exact(nextId) || rows.find((row) => row.index === here);
      if (hit) {
        meters = hit.meters;
        seconds = hit.seconds;
      }
    } else if (here >= 0) {
      stationId = Number(dir.stops[here].stationId);
      const hit = rows.find((row) => row.index === here);
      if (hit) {
        meters = hit.meters;
        seconds = hit.seconds;
      }
    }

    if (!Number.isFinite(stationId)) {
      // Không suy được trạm kế: lấy trạm gần xe nhất trong các trạm đã thấy xe.
      const closest = rows
        .filter((row) => Number.isFinite(row.meters))
        .sort((a, b) => a.meters - b.meters || a.index - b.index)[0];
      if (closest) {
        stationId = closest.queriedId;
        meters = closest.meters;
        seconds = closest.seconds;
      }
    }
    // Trạm xa nhất phía trước mà VinBus còn báo giờ tới (bến cuối hoặc trạm gần cuối).
    const ahead = rows
      .filter((row) => Number.isFinite(row.seconds))
      .sort((a, b) => b.index - a.index)[0];
    const currentId = rows.find((row) => Number.isFinite(row.currentId))?.currentId;
    buses.push({
      BienKiemSoat: sample.plate,
      Fleet: code,
      FleetCode: sample.name,
      PartRemained: meters,
      TimeRemained: seconds,
      directionId: sample.directionId,
      stationId: Number.isFinite(stationId) ? stationId : null,
      currentStationId: placesOf.has(currentId) ? currentId : null,
      routeId: sample.routeId,
      passed,
      aheadStationId: ahead ? ahead.queriedId : null,
      aheadIndex: ahead ? ahead.index : null,
      aheadMeters: ahead ? ahead.meters : null,
      aheadSeconds: ahead ? ahead.seconds : null,
    });
  }
  // live: đã có đủ xe của cả tuyến (một lần hỏi mọi trạm), không phải dò từng trạm.
  return { buses, live: Boolean(live), rows: live || null, directions };
}

// ---- Tắc đường trên tuyến ----
// VinBus báo cho mỗi xe quãng đường và thời gian tới từng trạm phía trước; chênh lệch giữa
// hai trạm liền nhau cho tốc độ dự kiến của đoạn đó. Lấy trung vị trên các xe có đi qua đoạn.
const JAM_KMH = 12;
const SLOW_KMH = 20;

function trafficLevel(kmh) {
  if (kmh < JAM_KMH) return "jam";
  if (kmh < SLOW_KMH) return "slow";
  return "free";
}

function routeTraffic(directions, rows) {
  const indexOf = new Map();
  for (const dir of directions) {
    dir.stops.forEach((stop, index) => indexOf.set(`${dir.direction}|${Number(stop.stationId)}`, index));
  }
  const perBus = new Map();
  for (const station of rows || []) {
    for (const route of Array.isArray(station.list) ? station.list : []) {
      for (const vehicle of Array.isArray(route.list) ? route.list : []) {
        const plate = plateKey(vehicle.busId || vehicle.vehicleNumber);
        const direction = Number(vehicle.direction);
        const meters = Number(vehicle.distance);
        const seconds = Number(vehicle.time);
        if (!plate || vehicle.type === 1 || !Number.isFinite(meters) || !Number.isFinite(seconds)) continue;
        const index = indexOf.get(`${direction}|${Number(station.stationId)}`);
        if (index == null) continue;
        const key = `${direction}|${plate}`;
        if (!perBus.has(key)) perBus.set(key, { direction, at: new Map() });
        perBus.get(key).at.set(index, { meters, seconds });
      }
    }
  }
  const samples = new Map();
  for (const bus of perBus.values()) {
    for (const [index, here] of bus.at) {
      const before = bus.at.get(index - 1);
      if (!before) continue;
      const meters = here.meters - before.meters;
      const seconds = here.seconds - before.seconds;
      if (meters <= 20 || seconds <= 0) continue;
      const kmh = (meters / seconds) * 3.6;
      if (kmh > 90) continue;
      const key = `${bus.direction}|${index}`;
      if (!samples.has(key)) samples.set(key, []);
      samples.get(key).push(kmh);
    }
  }
  return directions.map((dir) => {
    const segments = [];
    dir.stops.forEach((stop, index) => {
      const list = samples.get(`${dir.direction}|${index}`);
      if (!list || index === 0) return;
      list.sort((a, b) => a - b);
      const kmh = Math.round(list[Math.floor(list.length / 2)]);
      const level = trafficLevel(kmh);
      const segment = {
        index,
        from: dir.stops[index - 1].stationName,
        to: stop.stationName,
        kmh,
        level,
        buses: list.length,
      };
      // Chỉ gửi hình của đoạn chậm/tắc; đoạn thông thoáng đã có sẵn trên đường lộ trình.
      if (level !== "free") {
        const points = parsePathPoints(stop.pathPoints);
        if (points.length > 1) segment.points = points;
      }
      segments.push(segment);
    });
    return { direction: dir.direction, segments };
  });
}

async function fleetLive(code, lat, lng) {
  const match = await findVinbusRoute(code);
  if (!match) return null;
  const detail = await routeGeometry(match.routeId);
  const found = { match, detail, ...(await routeVehicles(detail, code, lat, lng, match.routeId)) };
  if (found.live) {
    found.traffic = routeTraffic(found.directions, found.rows);
    await addTerminalBuses(code, found).catch(() => {});
  }
  return found;
}

// Xe chiều ngược đang chạy về bến cuối, lấy từ dữ liệu cả tuyến của VinBus.
async function vinbusDepot(code, lat, lng) {
  const found = await fleetLive(code, lat, lng).catch(() => null);
  if (!found || !found.live) return [];
  const { directions, buses } = found;
  // Chiều của điểm = chiều có trạm gần điểm nhất; xe chiều kia chạy về bến rồi quay đầu qua điểm.
  const located = directions.filter((dir) => dir.stops.length && dir.here >= 0);
  let wanted = directions.filter((dir) => dir.stops.length);
  if (located.length) {
    const ours = located.reduce((best, dir) => (dir.hereMeters < best.hereMeters ? dir : best));
    const other = directions.filter((dir) => dir !== ours && dir.stops.length);
    if (other.length) wanted = other;
  }
  const out = [];
  for (const dir of wanted) {
    const last = dir.stops.length - 1;
    const where = terminalName(dir.stops[last].stationName);
    for (const bus of buses) {
      if (bus.directionId !== dir.direction || bus.aheadIndex == null) continue;
      const atTerminal = bus.aheadIndex === last;
      const via = atTerminal ? "" : ` · còn tới ${terminalName(dir.stops[bus.aheadIndex].stationName)}`;
      out.push({
        BienKiemSoat: bus.BienKiemSoat,
        Fleet: code,
        FleetCode: `Về bến ${where}${via}`,
        PartRemained: bus.aheadMeters,
        TimeRemained: bus.aheadSeconds,
        depot: true,
        atTerminal,
      });
    }
  }
  return out;
}

async function pooled(items, limit, worker) {
  const output = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      output[index] = await worker(items[index]);
    }
  }
  const workers = Math.min(limit, items.length);
  if (!workers) return output;
  await Promise.all(Array.from({ length: workers }, run));
  return output;
}

const estimateCache = new Map();
const ESTIMATE_TTL = 20000;

async function stationEstimates(stationId) {
  const key = String(stationId);
  const hit = estimateCache.get(key);
  if (hit && Date.now() - hit.at < ESTIMATE_TTL) return hit.rows;
  const rows = await vinbusGet(
    `/client/station/estimate_bus_to_station?regionCode=${VINBUS_REGION}&stationId=${stationId}&group=1&isInternalStation=0`
  );
  const list = Array.isArray(rows) ? rows : [];
  estimateCache.set(key, { at: Date.now(), rows: list });
  return list;
}

// Vị trí GPS một xe; giữ 10 giây để bản đồ cả tuyến không hỏi lại từng xe liên tục.
const busDetailCache = new Map();

function busDetail(stationId, routeId, busId) {
  const key = `${stationId}|${routeId}|${busId}`;
  const hit = busDetailCache.get(key);
  if (hit && Date.now() - hit.at < LIVE_TTL) return hit.value;
  const path = `/client/station/bus_detail?regionCode=${VINBUS_REGION}&stationId=${stationId}&routeId=${routeId}&busId=${encodeURIComponent(busId)}`;
  const value = vinbusGet(path).catch(async (error) => {
    if (!/giới hạn/.test(error.message)) throw error;
    await delay(2200);
    return vinbusGet(path);
  });
  if (busDetailCache.size > 2000) busDetailCache.clear();
  busDetailCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (busDetailCache.get(key)?.value === value) busDetailCache.delete(key);
  });
  return value;
}

function nearAnchor(pointLat, pointLng, lat, lng) {
  if (!Number.isFinite(pointLat) || !Number.isFinite(pointLng)) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return true;
  return metersBetween(pointLat, pointLng, lat, lng) <= 30000;
}

function plateKey(plate) {
  return String(plate || "")
    .replace(/[^0-9A-Za-z]/g, "")
    .toUpperCase();
}

async function mapBuses(stationId, lat, lng, fleet) {
  let places = [];
  let nearbyFailed = false;
  try {
    places = await stopPlaces(stationId, lat, lng);
  } catch {
    nearbyFailed = true;
    places = [];
  }
  const stationIds = [
    ...new Set(places.map((place) => place.stationId).filter(Boolean).map(String)),
  ];
  const failedStations = [];
  const estimates = await Promise.all(
    stationIds.map((id) =>
      stationEstimates(id).catch(() => {
        failedStations.push(id);
        return [];
      })
    )
  );
  const wanted = new Map();
  estimates.forEach((rows, index) => {
    const queriedId = stationIds[index];
    for (const route of rows) {
      const list = Array.isArray(route.list) ? route.list : [];
      for (const vehicle of list) {
        const busId = String(vehicle.busId || "").trim();
        if (!busId || vehicle.type === 1 || scheduledPlate(busId)) continue;
        const distance = Number(vehicle.distance);
        const previous = wanted.get(busId);
        if (previous && Number(previous.distance) <= distance) continue;
        const direction = Number.isFinite(Number(vehicle.direction))
          ? Number(vehicle.direction)
          : Number(route.direction);
        wanted.set(busId, {
          stationId: queriedId,
          routeId: route.routeId,
          direction: Number.isFinite(direction) ? direction : 0,
          busId,
          fleet: String(route.routeNo || ""),
          name: route.routeName || String(route.routeNo || ""),
          distance,
        });
      }
    }
  });
  const nearest = [...wanted.values()]
    .sort((a, b) => Number(a.distance) - Number(b.distance))
    .slice(0, 24);
  const fleetKey = fleet ? fleet.toUpperCase() : "";
  const gpsItems = fleetKey
    ? nearest.filter((item) => String(item.fleet).toUpperCase() === fleetKey)
    : nearest;
  const details = await pooled(gpsItems, fleetKey ? 3 : 6, (item) =>
    busDetail(item.stationId, item.routeId, item.busId).catch(() => null)
  );
  const buses = [];
  const missed = [];
  details.forEach((detail, index) => {
    const item = gpsItems[index];
    const pointLat = Number(detail?.lat);
    const pointLng = Number(detail?.lng);
    if (!detail || !Number.isFinite(pointLat) || !Number.isFinite(pointLng) || !nearAnchor(pointLat, pointLng, lat, lng)) {
      missed.push({
        plate: item.busId,
        fleet: item.fleet,
        name: item.name,
        stationId: item.stationId,
        routeId: item.routeId,
        direction: item.direction,
      });
      return;
    }
    buses.push({
      plate: detail.vehicleNumber || item.busId,
      fleet: String(detail.routeNo || item.fleet || ""),
      name: detail.routeName || item.name,
      lat: pointLat,
      lng: pointLng,
      deg: Number.isFinite(Number(detail.deg)) ? Number(detail.deg) : 0,
      speed: Number(detail.speed) > 0 ? Math.round(Number(detail.speed)) : 0,
      meters: Number.isFinite(Number(detail.distance)) ? Math.round(Number(detail.distance)) : null,
      seconds: Number.isFinite(Number(detail.time)) ? Math.round(Number(detail.time)) : null,
      stationId: item.stationId,
      routeId: item.routeId,
      direction: item.direction,
      stale: false,
    });
  });
  const unique = new Map();
  for (const bus of buses) {
    const key = plateKey(bus.plate);
    const previous = unique.get(key);
    if (!previous || Number(bus.meters) < Number(previous.meters)) unique.set(key, bus);
  }
  const shown = [...unique.values()];
  const lineItems = (fleetKey ? gpsItems : nearest).map((item) => ({
    routeId: item.routeId,
    direction: item.direction,
    fleet: item.fleet,
    name: item.name,
  }));
  let traffic = null;
  if (fleet) {
    try {
      const found = await fleetBusesOnRoute(fleet, lat, lng);
      traffic = found.traffic;
      const vehicles = found.vehicles || [];
      const stops = found.stops || new Map();
      const have = new Set(shown.map((bus) => plateKey(bus.plate)));
      const pending = [];
      for (const bus of vehicles) {
        const id = plateKey(bus.BienKiemSoat);
        if (!id || have.has(id) || bus.routeId == null || bus.routeId === "") continue;
        if (!Number.isFinite(Number(bus.stationId))) continue;
        have.add(id);
        pending.push(bus);
        lineItems.push({
          routeId: bus.routeId,
          direction: bus.directionId,
          fleet: bus.Fleet || fleet,
          name: bus.FleetCode || fleet,
        });
      }
      const extraDetails = await pooled(pending, 3, (bus) =>
        busDetail(bus.stationId, bus.routeId, bus.BienKiemSoat).catch(() => null)
      );
      extraDetails.forEach((detail, index) => {
        const bus = pending[index];
        let pointLat = Number(detail?.lat);
        let pointLng = Number(detail?.lng);
        let approx = false;
        if (!nearAnchor(pointLat, pointLng, lat, lng)) {
          const stop = stops.get(Number(bus.stationId));
          if (!stop) {
            missed.push({
              plate: bus.BienKiemSoat,
              fleet: bus.Fleet || fleet,
              name: bus.FleetCode || fleet,
              stationId: bus.stationId,
              routeId: bus.routeId,
              direction: bus.directionId,
            });
            return;
          }
          const nudged = nudgeStop(stop.lat, stop.lng, index);
          pointLat = nudged[0];
          pointLng = nudged[1];
          approx = true;
        }
        shown.push({
          plate: detail?.vehicleNumber || bus.BienKiemSoat,
          fleet: String(detail?.routeNo || bus.Fleet || fleet),
          name: detail?.routeName || bus.FleetCode || fleet,
          lat: pointLat,
          lng: pointLng,
          deg: Number.isFinite(Number(detail?.deg)) ? Number(detail.deg) : 0,
          speed: Number(detail?.speed) > 0 ? Math.round(Number(detail.speed)) : 0,
          meters: Number.isFinite(Number(detail?.distance))
            ? Math.round(Number(detail.distance))
            : Number.isFinite(Number(bus.PartRemained))
              ? Number(bus.PartRemained)
              : null,
          seconds: Number.isFinite(Number(detail?.time))
            ? Math.round(Number(detail.time))
            : Number.isFinite(Number(bus.TimeRemained))
              ? Number(bus.TimeRemained)
              : null,
          stationId: bus.stationId,
          routeId: bus.routeId,
          direction: Number.isFinite(Number(bus.directionId)) ? Number(bus.directionId) : 0,
          passed: Boolean(bus.passed),
          approx,
          stale: false,
        });
      });
      const placed = new Set(shown.map((bus) => plateKey(bus.plate)));
      for (let index = missed.length - 1; index >= 0; index -= 1) {
        if (placed.has(plateKey(missed[index].plate))) missed.splice(index, 1);
      }
    } catch {
      // Giữ các xe đã lấy được tại điểm đang chọn.
    }
  }
  await freshenFromTimbus(shown, stationId, lat, lng).catch(() => {});
  shown.sort((a, b) => Number(a.seconds) - Number(b.seconds));
  const capped = wanted.size > nearest.length ? wanted.size : shown.length;
  return {
    lat: Number.isFinite(lat) ? lat : places[0]?.lat ?? null,
    lng: Number.isFinite(lng) ? lng : places[0]?.lng ?? null,
    total: Math.max(capped, shown.length),
    buses: shown,
    routes: routeRefs(lineItems),
    missed,
    failedStations,
    keepAll: nearbyFailed,
    traffic,
  };
}

// ---- Vị trí xe theo timbus ----
// GPS VinBus của xe Transerco chỉ đổi 30–90 giây một lần và đã trễ sẵn 30–50 giây; timbus
// (nguồn của app Tìm Buýt) báo quãng đường còn lại tới điểm, đổi khoảng 5 giây một lần.
// Với xe đang tới điểm: lùi đúng quãng đó trên đường lộ trình tính từ điểm để ra vị trí mới.
const FRESH_TTL = 4000;
const freshPartCache = new Map();

function freshTimbusArrivals(stationId) {
  const key = String(stationId);
  const hit = freshPartCache.get(key);
  if (hit && Date.now() - hit.at < FRESH_TTL) return hit.value;
  const value = timbusArrivals(key);
  if (freshPartCache.size > 500) freshPartCache.clear();
  freshPartCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (freshPartCache.get(key)?.value === value) freshPartCache.delete(key);
  });
  return value;
}

function bearingBetween(from, to) {
  const rad = Math.PI / 180;
  const dLng = (to[1] - from[1]) * rad;
  const y = Math.sin(dLng) * Math.cos(to[0] * rad);
  const x =
    Math.cos(from[0] * rad) * Math.sin(to[0] * rad) -
    Math.sin(from[0] * rad) * Math.cos(to[0] * rad) * Math.cos(dLng);
  return ((Math.atan2(y, x) / rad) + 360) % 360;
}

// Điểm nằm trước trạm gần (lat,lng) đúng `metersBefore` mét theo đường lộ trình của chiều đó.
function placeAlongRoute(detail, direction, lat, lng, metersBefore) {
  const stops = (Array.isArray(detail?.stations) ? detail.stations : [])
    .filter((stop) => stop.stationDirection === Number(direction))
    .sort((a, b) => a.stationOrder - b.stationOrder);
  const here = anchorIndex(stops, lat, lng);
  if (here <= 0) return null;
  // pathPoints của một trạm là đoạn đường đi tới trạm đó.
  const line = [];
  for (let index = 1; index <= here; index += 1) {
    for (const point of parsePathPoints(stops[index].pathPoints)) {
      const last = line[line.length - 1];
      if (!last || last[0] !== point[0] || last[1] !== point[1]) line.push(point);
    }
  }
  if (line.length < 2) return null;
  let left = metersBefore;
  for (let index = line.length - 1; index > 0; index -= 1) {
    const to = line[index];
    const from = line[index - 1];
    const length = metersBetween(from[0], from[1], to[0], to[1]);
    if (!Number.isFinite(length) || length <= 0) continue;
    if (left <= length) {
      const part = 1 - left / length;
      return {
        lat: Math.round((from[0] + (to[0] - from[0]) * part) * 1e6) / 1e6,
        lng: Math.round((from[1] + (to[1] - from[1]) * part) * 1e6) / 1e6,
        deg: Math.round(bearingBetween(from, to)),
      };
    }
    left -= length;
  }
  return null;
}

async function freshenFromTimbus(buses, stationId, lat, lng) {
  if (!/^\d+$/.test(String(stationId || "")) || !buses.length) return;
  const rows = await freshTimbusArrivals(stationId);
  const byPlate = new Map(rows.map((row) => [plateKey(row.BienKiemSoat), row]));
  await pooled(buses, 4, async (bus) => {
    if (bus.passed || bus.routeId == null) return;
    const row = byPlate.get(plateKey(bus.plate));
    const meters = Number(row?.PartRemained);
    if (!row || !Number.isFinite(meters) || meters < 0 || meters > 20000) return;
    if (String(row.Fleet || "").toUpperCase() !== String(bus.fleet || "").toUpperCase()) return;
    const detail = await routeGeometry(bus.routeId).catch(() => null);
    const spot = placeAlongRoute(detail, bus.direction, lat, lng, meters);
    if (!spot) return;
    // Lệch quá xa GPS (sai chiều/sai đường) thì giữ GPS.
    if (!bus.approx && metersBetween(spot.lat, spot.lng, bus.lat, bus.lng) > 2500) return;
    bus.lat = spot.lat;
    bus.lng = spot.lng;
    bus.deg = spot.deg;
    bus.meters = Math.round(meters);
    if (Number.isFinite(Number(row.TimeRemained))) bus.seconds = Number(row.TimeRemained);
    bus.approx = false;
    bus.source = "timbus";
  });
}

function nudgeStop(lat, lng, index) {
  const angle = ((index * 137.5) * Math.PI) / 180;
  const meters = 22;
  const dLat = (meters * Math.cos(angle)) / 111320;
  const dLng = (meters * Math.sin(angle)) / (111320 * Math.cos((lat * Math.PI) / 180));
  return [lat + dLat, lng + dLng];
}

async function fleetBusesOnRoute(code, lat, lng) {
  const found = await fleetLive(code, lat, lng);
  if (!found) return { vehicles: [], stops: new Map(), traffic: null };
  const { detail, buses: vehicles, traffic } = found;
  const stops = new Map();
  for (const stop of Array.isArray(detail?.stations) ? detail.stations : []) {
    const stopLat = Number(stop.lat);
    const stopLng = Number(stop.lng);
    if (!Number.isFinite(stopLat) || !Number.isFinite(stopLng)) continue;
    stops.set(Number(stop.stationId), { lat: stopLat, lng: stopLng });
  }
  return { vehicles, stops, traffic: traffic || null };
}

const partCache = new Map();

async function cachedTimbusArrivals(stationId) {
  const key = String(stationId);
  const hit = partCache.get(key);
  if (hit && Date.now() - hit.at < ESTIMATE_TTL) return hit.rows;
  const rows = await timbusArrivals(key);
  partCache.set(key, { at: Date.now(), rows });
  return rows;
}

async function timbusSearchJson(body) {
  const upstream = await timbusPost("/Engine/Business/Search/action.ashx", body);
  try {
    return JSON.parse(upstream.text);
  } catch {
    throw new Error("Không đọc được dữ liệu tuyến timbus.vn.");
  }
}

function timbusFleet(code) {
  const key = code.toUpperCase();
  return stored("timbus-fleet", key, async () => {
    const found = await timbusSearchJson(`act=searchfull&typ=1&key=${encodeURIComponent(code)}`);
    const rows = Array.isArray(found?.dt?.Data) ? found.dt.Data : [];
    const match = rows.find(
      (row) => row.ObjectType === 1 && String(row.FleedCode || "").toUpperCase() === key
    );
    if (!match) return null;
    const detail = await timbusSearchJson(`act=fleetdetail&fid=${Number(match.ObjectID)}`);
    if (!detail?.st || !detail.dt) return null;
    const stations = (side) =>
      (Array.isArray(side?.Station) ? side.Station : []).map((stop) => ({
        id: String(stop.ObjectID),
        name: String(stop.Name || ""),
        lat: Number(stop.Geo?.Lat),
        lng: Number(stop.Geo?.Lng),
      }));
    return { code: key, go: stations(detail.dt.Go), re: stations(detail.dt.Re) };
  });
}

function terminalName(name) {
  return String(name || "")
    .normalize("NFC")
    .replace(/^\([A-Z]\)\s*/i, "")
    .replace(/\s*[-–]\s*Tuy\S*\s+[A-Z0-9]+\s*$/iu, "")
    .trim();
}

function sideContains(stops, cityIds, lat, lng) {
  if (stops.some((stop) => cityIds.has(stop.id))) return true;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return stops.some((stop) => metersBetween(lat, lng, stop.lat, stop.lng) <= 120);
}

async function depotBuses(code, cityIds, lat, lng) {
  const fromVinbus = await vinbusDepot(code, lat, lng);
  if (fromVinbus.length) return fromVinbus;
  const fleet = await timbusFleet(code);
  if (!fleet) return [];
  const sides = [fleet.go, fleet.re];
  const contains = sides.map((stops) => stops.length > 0 && sideContains(stops, cityIds, lat, lng));
  // Chiều ngược = chiều không đi qua điểm; xe chạy hết chiều đó, quay đầu ở bến rồi mới qua điểm.
  let opposite = sides;
  if (contains[0] && !contains[1]) opposite = [sides[1]];
  else if (contains[1] && !contains[0]) opposite = [sides[0]];
  const kept = new Map();
  const add = (row, stop, terminal, atTerminal) => {
    const plate = plateKey(row.BienKiemSoat);
    const previous = kept.get(plate);
    if (previous) {
      if (previous.atTerminal && !atTerminal) return;
      if (previous.atTerminal === atTerminal && Number(previous.TimeRemained) <= Number(row.TimeRemained)) return;
    }
    const where = terminalName(terminal.name);
    kept.set(plate, {
      BienKiemSoat: row.BienKiemSoat,
      Fleet: String(row.Fleet),
      FleetCode: atTerminal ? `Về bến ${where}` : `Về bến ${where} · còn tới ${terminalName(stop.name)}`,
      PartRemained: row.PartRemained,
      TimeRemained: row.TimeRemained,
      depot: true,
      atTerminal,
    });
  };
  for (const stops of opposite.filter((side) => side.length)) {
    const { terminal, terminalRows, nearLast, nearRows } = await timbusTerminalRows(fleet, stops);
    for (const row of terminalRows) add(row, terminal, terminal, true);
    nearLast.forEach((stop, index) => {
      for (const row of nearRows[index]) add(row, stop, terminal, false);
    });
  }
  return [...kept.values()];
}

// Xe của tuyến đang chạy tới bến cuối của một chiều timbus (và tới 2 trạm gần cuối).
async function timbusTerminalRows(fleet, stops) {
  const ours = (row) =>
    String(row.Fleet || "").toUpperCase() === fleet.code &&
    plateKey(row.BienKiemSoat) &&
    !scheduledPlate(row.BienKiemSoat);
  const terminal = stops[stops.length - 1];
  const nearLast = stops.slice(Math.max(0, stops.length - 3), stops.length - 1).reverse();
  const [atTerminal, ...nearAll] = await Promise.all(
    [terminal, ...nearLast].map((stop) => cachedTimbusArrivals(stop.id).catch(() => []))
  );
  const nearRows = nearAll.map((rows) => rows.filter(ours));
  // Bến cuối là bến chung hai chiều: timbus ghi "(Về bến)" cho xe đang chạy vào bến,
  // "(Xuất bến)" cho lượt quay đầu. Không có nhãn đó thì giữ xe cùng nhãn với trạm gần cuối.
  const label = (row) => String(row.FleetCode || "").normalize("NFC");
  const mine = atTerminal.filter(ours);
  const arriving = mine.filter((row) => /Về bến/i.test(label(row)));
  const labels = new Set();
  for (const rows of nearRows) for (const row of rows) labels.add(label(row));
  const terminalRows = arriving.length
    ? arriving
    : mine.filter((row) => labels.has(label(row)) && !/Xuất bến/i.test(label(row)));
  return { terminal, terminalRows, nearLast, nearRows };
}

// VinBus không báo giờ tới bến cuối, nên xe đã qua trạm gần cuối biến mất khỏi dữ liệu VinBus.
// Bù bằng timbus tại bến cuối: thêm xe còn thiếu, và gắn giờ tới bến cho xe đã có.
async function addTerminalBuses(code, found) {
  const fleet = await timbusFleet(code).catch(() => null);
  if (!fleet) return;
  const sides = [fleet.go, fleet.re].filter((side) => side.length);
  const seen = new Map();
  for (const bus of found.buses) seen.set(plateKey(bus.BienKiemSoat), bus);
  await Promise.all(
    found.directions.map(async (dir) => {
      const last = dir.stops.length - 1;
      if (last < 0) return;
      const end = dir.stops[last];
      let side = null;
      let best = 400;
      for (const stops of sides) {
        const tail = stops[stops.length - 1];
        const meters = metersBetween(Number(end.lat), Number(end.lng), tail.lat, tail.lng);
        if (meters < best) {
          best = meters;
          side = stops;
        }
      }
      if (!side) return;
      const { terminalRows } = await timbusTerminalRows(fleet, side).catch(() => ({ terminalRows: [] }));
      for (const row of terminalRows) {
        const key = plateKey(row.BienKiemSoat);
        const meters = Number.isFinite(Number(row.PartRemained)) ? Math.round(Number(row.PartRemained)) : null;
        const seconds = Number.isFinite(Number(row.TimeRemained)) ? Math.round(Number(row.TimeRemained)) : null;
        const known = seen.get(key);
        if (known) {
          if (known.directionId !== dir.direction) continue;
          known.aheadStationId = Number(end.stationId);
          known.aheadIndex = last;
          known.aheadMeters = meters;
          known.aheadSeconds = seconds;
          continue;
        }
        const bus = {
          BienKiemSoat: String(row.BienKiemSoat).trim(),
          Fleet: code,
          FleetCode: found.detail?.routeName || code,
          PartRemained: meters,
          TimeRemained: seconds,
          directionId: dir.direction,
          stationId: Number(end.stationId),
          currentStationId: null,
          routeId: found.match.routeId,
          passed: dir.here >= 0 && dir.here < last,
          aheadStationId: Number(end.stationId),
          aheadIndex: last,
          aheadMeters: meters,
          aheadSeconds: seconds,
          nearTerminal: true,
        };
        seen.set(key, bus);
        found.buses.push(bus);
      }
    })
  );
}

async function mergedArrivals(stationId, lat, lng, extraRoutes = []) {
  const places = await stopPlaces(stationId, lat, lng).catch(() => []);
  const cityIds = new Set();
  if (/^\d+$/.test(stationId)) cityIds.add(stationId);
  for (const place of places) {
    if (place.cityId) cityIds.add(place.cityId);
  }
  const estimateIds = [
    ...new Set(places.map((place) => place.stationId).filter(Boolean).map(String)),
  ];
  const batches = await Promise.all([
    ...[...cityIds].map((id) => timbusArrivals(id).catch(() => [])),
    ...estimateIds.map((id) => vinbusArrivals(id).catch(() => [])),
  ]);
  const routes = [...new Set(places.flatMap((place) => place.routes))];
  const dt = dedupeBuses(batches.flat());
  const served = new Set(dt.map((bus) => String(bus.Fleet || "").toUpperCase()));
  const idle = [
    ...new Set([...routes, ...extraRoutes].map((code) => String(code).toUpperCase())),
  ].filter((code) => code && !served.has(code));
  const depotBatches = await pooled(idle, 4, (code) =>
    depotBuses(code, cityIds, lat, lng).catch(() => [])
  );
  const depot = depotBatches
    .flat()
    .sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
  return {
    success: true,
    dt,
    depot,
  };
}

function parsePathPoints(value) {
  const line = [];
  for (const pair of String(value || "").trim().split(/\s+/)) {
    if (!pair) continue;
    const [lng, lat] = pair.split(",").map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const point = [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5];
    const last = line[line.length - 1];
    if (last && last[0] === point[0] && last[1] === point[1]) continue;
    line.push(point);
  }
  return line;
}

function directionLine(detail, direction) {
  const stations = (Array.isArray(detail?.stations) ? detail.stations : [])
    .filter((stop) => stop.stationDirection === direction)
    .sort((a, b) => a.stationOrder - b.stationOrder);
  const line = [];
  for (const stop of stations) {
    const segment = parsePathPoints(stop.pathPoints);
    if (!segment.length && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))) {
      segment.push([Number(stop.lat), Number(stop.lng)]);
    }
    for (const point of segment) {
      const last = line[line.length - 1];
      if (last && last[0] === point[0] && last[1] === point[1]) continue;
      line.push(point);
    }
  }
  return line;
}

function routeGeometry(routeId, opts) {
  return stored("vinbus-route", String(routeId), async () => {
    const detail = await vinbusGet(
      `/client/route/detail?routeId=${encodeURIComponent(routeId)}&regionCode=${VINBUS_REGION}`
    );
    if (!detail || typeof detail !== "object") throw new Error("Không đọc được lộ trình VinBus.");
    return detail;
  }, opts);
}

// Danh sách trạm VinBus (để tìm theo tên): gom từ lộ trình mọi tuyến đã lưu.
// Có trạm chỉ VinBus có (vd "Cầu Ánh Sáng" của SMC1), timbus không tìm ra.
let vinbusStations = [];

async function buildVinbusStations(routes) {
  const byId = new Map();
  const details = await pooled(routes.filter((row) => row && row.routeId != null), 6, (row) =>
    routeGeometry(row.routeId).catch(() => null)
  );
  details.forEach((detail, index) => {
    if (!detail) return;
    const code = String(detail.routeNo || routes[index].routeNo || "").trim();
    for (const stop of Array.isArray(detail.stations) ? detail.stations : []) {
      const lat = Number(stop.lat);
      const lng = Number(stop.lng);
      if (stop.stationId == null || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      let entry = byId.get(stop.stationId);
      if (!entry) {
        const name = String(stop.stationName || "").trim();
        const address = String(stop.stationAddress || "").trim();
        entry = { name, address, lat, lng, routes: new Set(), folded: fold(`${name} ${address}`) };
        byId.set(stop.stationId, entry);
      }
      if (code) entry.routes.add(code);
    }
  });
  if (byId.size) vinbusStations = [...byId.values()];
}

function searchVinbusStations(query, exclude) {
  const words = fold(query).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return [];
  return vinbusStations
    .filter((stop) => words.every((word) => stop.folded.includes(word)))
    .filter((stop) => !exclude.has(fold(stop.name)))
    .slice(0, 20)
    .map((stop) => ({
      ObjectType: 2,
      ObjectID: "",
      Name: stop.name,
      Street: stop.address && stop.address !== stop.name ? stop.address : "",
      FleetOver: [...stop.routes].sort((a, b) => a.localeCompare(b, "vi", { numeric: true })).join(","),
      Geo: { Lat: stop.lat, Lng: stop.lng },
      Source: "vinbus",
    }));
}

// Đồng bộ định kỳ: danh mục điểm timbus, danh sách tuyến và lộ trình mọi tuyến VinBus.
// stored() chỉ hỏi nguồn khi bản lưu đã quá 1 giờ, nên kiểm tra mỗi 10 phút là đủ.
// Điểm gộp theo ô/điểm (tile, places) làm mới khi có người xem và bản lưu quá 1 giờ.
let syncing = null;

function syncStatic() {
  if (syncing) return syncing;
  syncing = (async () => {
    const started = Date.now();
    await timbusCatalog({ wait: true }).catch((error) => console.log(`Đồng bộ danh mục timbus lỗi: ${error.message}`));
    const routes = await hanoiRouteList({ wait: true }).catch((error) => {
      console.log(`Đồng bộ danh sách tuyến VinBus lỗi: ${error.message}`);
      return [];
    });
    let failed = 0;
    await pooled(routes.filter((row) => row && row.routeId != null), 3, (row) =>
      routeGeometry(row.routeId, { wait: true }).catch(() => {
        failed += 1;
      })
    );
    const catalog = catalogLast;
    await buildVinbusStations(routes);
    if (Date.now() - started < 2000 && !failed) return; // mọi thứ còn mới, không hỏi nguồn
    console.log(
      `Đồng bộ dữ liệu cố định xong (${Math.round((Date.now() - started) / 1000)} s): ` +
        `${catalog ? catalog.stops.size : 0} điểm timbus, ${routes.length} tuyến VinBus` +
        (failed ? `, ${failed} lộ trình lỗi` : "")
    );
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}

// Chỉ trả khóa lộ trình; trình duyệt tự lấy hình lộ trình qua /api/route-shape và giữ trong ngày.
function routeRefs(buses) {
  const refs = new Map();
  for (const bus of buses) {
    if (bus.routeId == null || bus.routeId === "") continue;
    const key = `${bus.routeId}|${bus.direction}`;
    if (!refs.has(key)) {
      refs.set(key, {
        routeId: bus.routeId,
        direction: bus.direction,
        fleet: bus.fleet,
        name: bus.name,
      });
    }
  }
  return [...refs.values()];
}

async function routeShape(routeId) {
  const detail = await routeGeometry(routeId);
  return {
    routeId,
    code: detail.routeNo || "",
    name: detail.routeName || "",
    directions: [0, 1].map((direction) => {
      const points = directionLine(detail, direction);
      return { direction, points: points.length > 1 ? points : [] };
    }),
  };
}

function directionStops(stations, direction) {
  return stations
    .filter((stop) => stop.stationDirection === direction)
    .sort((a, b) => a.stationOrder - b.stationOrder)
    .map((stop) => ({
      name: stop.stationName,
      address: stop.stationAddress || "",
      lat: stop.lat,
      lng: stop.lng,
      stationId: stop.stationId,
    }));
}

async function vinbusRouteInfo(code) {
  const match = await findVinbusRoute(code);
  if (!match) return null;
  const detail = await routeGeometry(match.routeId);
  const stations = Array.isArray(detail.stations) ? detail.stations : [];
  const directions = [0, 1]
    .map((id) => {
      const stops = directionStops(stations, id);
      if (!stops.length) return null;
      const from = stops[0].name;
      const to = stops[stops.length - 1].name;
      return { id, title: `${from} → ${to}`, stops };
    })
    .filter(Boolean);
  return {
    routeId: match.routeId,
    code: detail.routeNo || code,
    name: detail.routeName || match.routeName || code,
    operationTime: detail.operationTime || "",
    headway: detail.headway ?? null,
    directions,
  };
}

async function vinbusVehicles(code, lat, lng) {
  const found = await fleetLive(code, lat, lng);
  if (!found) return null;
  return { code, vehicles: found.buses, live: found.live, traffic: found.traffic || null };
}

function sendJson(res, status, payload, cache = "no-store") {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": status === 200 ? cache : "no-store",
  });
  res.end(body);
}

const STATIC_CACHE = "public, max-age=3600";

function readPoint(reqUrl) {
  const num = (name) => {
    const raw = reqUrl.searchParams.get(name);
    return raw == null || raw.trim() === "" ? NaN : Number(raw);
  };
  return { lat: num("lat"), lng: num("lng") };
}

// stationId và/hoặc tọa độ của điểm dừng; trả null nếu đã báo lỗi.
function readStop(reqUrl, res) {
  const { stationId } = readQuery(reqUrl);
  const { lat, lng } = readPoint(reqUrl);
  const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
  if (!hasPoint && !/^\d+$/.test(stationId)) {
    sendJson(res, 400, { error: "Cần mã điểm dừng hoặc tọa độ." });
    return null;
  }
  if (stationId && !/^\d+$/.test(stationId)) {
    sendJson(res, 400, { error: "Mã điểm dừng không hợp lệ." });
    return null;
  }
  return { stationId, lat, lng };
}

function readCode(reqUrl, res) {
  const code = (reqUrl.searchParams.get("code") || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(code)) {
    sendJson(res, 400, { error: "Mã tuyến VinBus không hợp lệ." });
    return null;
  }
  return code;
}

function readQuery(reqUrl) {
  const q = reqUrl.searchParams;
  return {
    stationId: (q.get("stationId") || "").trim(),
    fleet: (q.get("fleet") || "").trim(),
    q: (q.get("q") || "").trim(),
  };
}

const SEARCH_NOISE = new Set(["tower", "towers", "building", "plaza"]);

async function fetchStopSearch(key) {
  const upstream = await timbusPost(
    "/Engine/Business/Search/action.ashx",
    `act=searchfull&typ=2&key=${encodeURIComponent(key)}`
  );
  let data;
  try {
    data = JSON.parse(upstream.text);
  } catch {
    const error = new Error("Không đọc được kết quả tìm điểm dừng.");
    error.status = 502;
    throw error;
  }
  return data;
}

function stopRows(data) {
  return Array.isArray(data?.dt?.Data) ? data.dt.Data : [];
}

async function searchStops(query) {
  let data = await fetchStopSearch(query);
  let rows = stopRows(data);
  const folded = fold(query);
  if (!rows.length) {
    const words = folded
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3 && !SEARCH_NOISE.has(word));
    const relaxed = words.join(" ");
    if (relaxed && relaxed !== folded.trim()) {
      data = await fetchStopSearch(relaxed);
      rows = stopRows(data);
    }
  }

  // Bổ sung trạm VinBus khớp tên mà timbus không có.
  if (!vinbusStations.length) syncStatic();
  const extra = searchVinbusStations(query, new Set(rows.map((row) => fold(row.Name || ""))));
  if (extra.length) {
    rows = [...rows, ...extra];
    data = { ...(data || {}), dt: { ...(data?.dt || {}), Data: rows } };
  }

  const wantsVincomTower = folded.includes("vincom") && folded.includes("tower");
  if (wantsVincomTower && rows.length) {
    rows.sort((a, b) => {
      const rank = (row) =>
        String(row.ObjectID) === "36" || fold(row.Name || "").includes("ba trieu") ? 0 : 1;
      return rank(a) - rank(b);
    });
    for (const row of rows) {
      if (String(row.ObjectID) === "36") {
        row.Name = "Vincom Tower — VinCom Center Bà Triệu";
      }
    }
    data.dt.Data = rows;
  }
  return data;
}

async function handleApi(req, res, reqUrl) {
  try {
    // ---- Dữ liệu cố định: trình duyệt giữ trong ngày ----
    if (reqUrl.pathname === "/api/places") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const places = await stopPlaces(stop.stationId, stop.lat, stop.lng);
      const routes = [...new Set(places.flatMap((place) => place.routes))];
      const partial = !catalogLast || Boolean(places.partial);
      sendJson(res, 200, { places, routes, partial }, partial ? "no-store" : STATIC_CACHE);
      return;
    }

    if (reqUrl.pathname === "/api/stops-tile") {
      const tile = /^(-?\d{1,5})_(-?\d{1,5})$/.exec(reqUrl.searchParams.get("tile") || "");
      if (!tile) {
        sendJson(res, 400, { error: "Ô bản đồ không hợp lệ." });
        return;
      }
      const data = await tileGroups(Number(tile[1]), Number(tile[2]));
      sendJson(res, 200, { tile: tile[0], ...data }, data.partial ? "no-store" : STATIC_CACHE);
      return;
    }

    if (reqUrl.pathname === "/api/route-shape") {
      const routeId = (reqUrl.searchParams.get("routeId") || "").trim();
      if (!/^[\w-]{1,40}$/.test(routeId)) {
        sendJson(res, 400, { error: "Mã lộ trình không hợp lệ." });
        return;
      }
      sendJson(res, 200, await routeShape(routeId), STATIC_CACHE);
      return;
    }

    if (reqUrl.pathname === "/api/vinbus/route") {
      const code = readCode(reqUrl, res);
      if (!code) return;
      const route = await vinbusRouteInfo(code);
      if (!route) {
        sendJson(res, 404, { error: `Không có lộ trình VinBus cho tuyến ${code}.` });
        return;
      }
      sendJson(res, 200, route, STATIC_CACHE);
      return;
    }

    // ---- Dữ liệu sống: vị trí, thời gian xe ----
    if (reqUrl.pathname === "/api/vinbus/vehicles") {
      const code = readCode(reqUrl, res);
      if (!code) return;
      const { lat, lng } = readPoint(reqUrl);
      const data = await vinbusVehicles(code, lat, lng);
      if (!data) {
        sendJson(res, 404, { error: `Không có lộ trình VinBus cho tuyến ${code}.` });
        return;
      }
      sendJson(res, 200, data);
      return;
    }

    if (reqUrl.pathname === "/api/depot") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const code = (reqUrl.searchParams.get("code") || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{1,10}$/.test(code)) {
        sendJson(res, 400, { error: "Mã tuyến không hợp lệ." });
        return;
      }
      const places = await stopPlaces(stop.stationId, stop.lat, stop.lng).catch(() => []);
      const cityIds = new Set(places.map((place) => place.cityId).filter(Boolean));
      if (stop.stationId) cityIds.add(stop.stationId);
      const depot = await depotBuses(code, cityIds, stop.lat, stop.lng);
      depot.sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
      sendJson(res, 200, { code, depot });
      return;
    }

    if (reqUrl.pathname === "/api/arrivals") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const { stationId, lat, lng } = stop;
      const extraRoutes = String(reqUrl.searchParams.get("routes") || "")
        .split(",")
        .map((code) => code.trim().toUpperCase())
        .filter((code) => /^[A-Z0-9]{1,10}$/.test(code))
        .slice(0, 30);
      const data = await mergedArrivals(stationId, lat, lng, extraRoutes);
      sendJson(res, 200, data);
      return;
    }

    if (reqUrl.pathname === "/api/map") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const { stationId, lat, lng } = stop;
      const fleet = String(reqUrl.searchParams.get("fleet") || "").trim().toUpperCase();
      const selected = /^[A-Z0-9]{2,10}$/.test(fleet) ? fleet : "";
      const data = await mapBuses(stationId, lat, lng, selected);
      sendJson(res, 200, data);
      return;
    }

    if (reqUrl.pathname === "/api/stops") {
      const { q } = readQuery(reqUrl);
      if (q.length < 2) {
        sendJson(res, 400, { error: "Nhập ít nhất 2 ký tự để tìm điểm dừng." });
        return;
      }
      if (q.length > 80) {
        sendJson(res, 400, { error: "Từ khóa quá dài." });
        return;
      }
      const data = await searchStops(q);
      sendJson(res, 200, data);
      return;
    }

    sendJson(res, 404, { error: "Không có API này." });
  } catch (error) {
    sendJson(res, 502, {
      error: error.message || "Không kết nối được timbus.vn.",
    });
  }
}

function serveStatic(res, reqUrl) {
  let rel = decodeURIComponent(reqUrl.pathname);
  if (rel === "/") rel = "/index.html";
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Không tìm thấy trang.");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (reqUrl.pathname.startsWith("/api/")) {
    if (reqUrl.pathname === "/api/me" || reqUrl.pathname.startsWith("/api/me/") || reqUrl.pathname.startsWith("/api/auth/")) {
      handleAuth(req, res, reqUrl).then((handled) => {
        if (!handled) sendJson(res, 404, { error: "Không có API này." });
      });
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Chỉ hỗ trợ GET." });
      return;
    }
    handleApi(req, res, reqUrl);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    res.end();
    return;
  }
  serveStatic(res, reqUrl);
});

if (require.main === module) {
  const host = process.env.HOST || "0.0.0.0";
  server.listen(PORT, host, () => {
    const proxy = getProxy();
    // Nạp sẵn danh mục điểm (từ DB nếu có) để lần gọi đầu không phải chờ, rồi đồng bộ định kỳ.
    timbusCatalog().then(
      (catalog) => console.log(`Danh mục timbus: ${catalog.stops.size} điểm, ${catalog.fleets} tuyến`),
      (error) => console.log(`Chưa dựng được danh mục timbus: ${error.message}`)
    );
    setTimeout(syncStatic, 15 * 1000);
    setInterval(syncStatic, 10 * 60 * 1000).unref();
    console.log(`Bus stop checker: http://127.0.0.1:${PORT}`);
    console.log(proxy ? `Proxy: ${proxy.href}` : "Proxy: direct");
  });
}

module.exports = { clusterPlaces, samePlace };
