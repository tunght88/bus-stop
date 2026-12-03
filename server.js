const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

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

function vinbusRequest(target, socket) {
  const headers = {
    Accept: "application/json",
    Host: target.host,
    Origin: "https://maps.vinbus.vn",
    Referer: "https://maps.vinbus.vn/",
  };
  const options = {
    hostname: target.hostname,
    port: 443,
    path: `${target.pathname}${target.search}`,
    method: "GET",
    headers,
    timeout: 25000,
  };
  if (socket) {
    options.socket = socket;
    options.agent = false;
  }
  return https.request(options);
}

function vinbusFetch(pathname) {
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
      const req = vinbusRequest(target);
      req.on("timeout", () => req.destroy(new Error("Không kết nối được VinBus.")));
      req.on("error", () => done(new Error("Không kết nối được VinBus.")));
      req.on("response", onResponse);
      req.end();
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
      const req = vinbusRequest(target, socket);
      req.on("timeout", () => req.destroy(new Error("Không kết nối được VinBus.")));
      req.on("error", () => done(new Error("Không kết nối được VinBus.")));
      req.on("response", onResponse);
      req.end();
    });
    connect.end();
  });
}

let hanoiRoutes;

async function hanoiRouteList() {
  if (hanoiRoutes) return hanoiRoutes;
  const rows = await vinbusGet(`/client/route/list?regionCode=${VINBUS_REGION}`);
  if (!Array.isArray(rows)) throw new Error("Danh sách tuyến VinBus không hợp lệ.");
  hanoiRoutes = rows;
  return rows;
}

const MERGE_METERS = 70;
const VINBUS_ROUTE = /^(E\d|OCT|GRP|HP\d|BRT)/i;

function metersBetween(lat1, lng1, lat2, lng2) {
  const earth = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dLng / 2) ** 2;
  return 2 * earth * Math.asin(Math.min(1, Math.sqrt(h)));
}

function isVinbusRoute(code) {
  return VINBUS_ROUTE.test(String(code || ""));
}

async function nearbyPlaces(lat, lng) {
  const rows = await vinbusGet(
    `/client/station/near?lat=${lat}&lng=${lng}&r=${MERGE_METERS + 50}&regionCode=${VINBUS_REGION}`
  );
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => {
      const routes = Array.isArray(row.arrRouteNo) ? row.arrRouteNo.map(String) : [];
      return {
        name: row.stationName || "",
        address: row.stationAddress || "",
        lat: row.lat,
        lng: row.lng,
        stationId: row.stationId,
        cityId: row.referCityStationId ? String(row.referCityStationId) : "",
        routes,
        kind: routes.length && routes.every(isVinbusRoute) ? "vinbus" : "city",
        meters: Math.round(metersBetween(lat, lng, Number(row.lat), Number(row.lng))),
      };
    })
    .filter((place) => Number.isFinite(place.meters) && place.meters <= MERGE_METERS)
    .sort((a, b) => a.meters - b.meters);
}

const ADDRESS_NOISE = new Set([
  "tttm", "trung", "tam", "thuong", "mai",
  "center", "centre", "tower", "towers", "building", "plaza",
  "tuyen", "xe", "buyt", "diem", "dung",
  "so", "nha", "cho", "gan", "truoc", "sau", "bien", "toa",
  "va", "tai", "cua",
]);

function foldAddress(text) {
  return fold(String(text || ""))
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function placeText(place) {
  return foldAddress(`${place?.name || ""} ${place?.address || ""}`);
}

function isOpposite(place) {
  return /\bdoi dien\b|\bben kia\b/.test(placeText(place));
}

function houseNumber(place) {
  for (const raw of [place?.name, place?.address]) {
    const text = foldAddress(raw).replace(/^(doi dien|ben kia)\s+/, "");
    const match = text.match(/^(?:so\s+)?(\d+)/);
    if (match) return Number(match[1]);
  }
  return null;
}

function addressTokens(place) {
  const text = placeText(place)
    .replace(/\bdoi dien\b/g, " ")
    .replace(/\bben kia\b/g, " ");
  const tokens = new Set();
  for (const word of text.split(/\s+/)) {
    if (word.length < 2 || ADDRESS_NOISE.has(word) || /^\d+$/.test(word)) continue;
    tokens.add(word);
  }
  return tokens;
}

function addressesSimilar(left, right) {
  const a = addressTokens(left);
  const b = addressTokens(right);
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  const min = Math.min(a.size, b.size);
  const max = Math.max(a.size, b.size);
  if (shared / min < 0.75) return false;
  if (min >= 3 && shared / max <= 0.5) return false;
  const numberA = houseNumber(left);
  const numberB = houseNumber(right);
  if (numberA != null && numberB != null && Math.abs(numberA - numberB) > 40) return false;
  return true;
}

function samePlace(anchor, place) {
  if (anchor.stationId && place.stationId && String(anchor.stationId) === String(place.stationId)) {
    return true;
  }
  if (isOpposite(anchor) !== isOpposite(place)) return false;
  if (!addressesSimilar(anchor, place)) return false;
  const numberA = houseNumber(anchor);
  const numberB = houseNumber(place);
  if (numberA != null && numberB != null && numberA % 2 !== numberB % 2) return false;
  return true;
}

function clusterPlaces(places, stationId) {
  if (!places.length) return [];
  const anchor =
    places.find((place) => place.cityId && String(place.cityId) === String(stationId)) || places[0];
  return places.filter((place) => samePlace(anchor, place));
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

async function routeVehicles(detail, code, lat, lng) {
  const stations = Array.isArray(detail.stations) ? detail.stations : [];
  const wanted = code.toUpperCase();
  const directions = [0, 1].map((direction) => {
    const stops = stations
      .filter((stop) => stop.stationDirection === direction)
      .sort((a, b) => a.stationOrder - b.stationOrder);
    return { direction, stops, here: anchorIndex(stops, lat, lng) };
  });
  const byId = new Map();
  for (const dir of directions) {
    dir.stops.forEach((stop, index) => {
      byId.set(Number(stop.stationId), { index, direction: dir.direction });
    });
  }
  const sightings = new Map();
  const queried = new Set();

  function absorb(rows, queriedId) {
    const place = byId.get(Number(queriedId));
    if (!place || !Array.isArray(rows)) return;
    for (const route of rows) {
      if (String(route.routeNo || "").toUpperCase() !== wanted) continue;
      const routeDir = Number(route.direction);
      if (Number.isFinite(routeDir) && routeDir !== place.direction) continue;
      const list = Array.isArray(route.list) ? route.list : [];
      for (const vehicle of list) {
        const rawPlate = vehicle.busId || vehicle.vehicleNumber || "";
        if (vehicle.type === 1 || scheduledPlate(rawPlate)) continue;
        const vehicleDir = Number.isFinite(Number(vehicle.direction))
          ? Number(vehicle.direction)
          : routeDir;
        if (Number.isFinite(vehicleDir) && vehicleDir !== place.direction) continue;
        const plate = String(rawPlate).trim();
        const key = `${place.direction}|${plate.replace(/[^0-9A-Za-z]/g, "").toUpperCase()}`;
        if (key.endsWith("|")) continue;
        const rowsForBus = sightings.get(key) || [];
        rowsForBus.push({
          plate,
          name: route.routeName || code,
          routeId: route.routeId,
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

  await pull(directions.flatMap((dir) => queryPlan(dir.stops, dir.here)));
  const followUps = [];
  for (const rows of sightings.values()) {
    const dir = directions.find((item) => item.direction === rows[0].directionId);
    const here = dir ? dir.here : -1;
    if (here < 0 || rows.some((row) => row.index === here)) continue;
    const nextId = rows.find((row) => Number.isFinite(row.nextId))?.nextId;
    const next = byId.get(nextId);
    if (next && next.direction === rows[0].directionId && next.index > here) followUps.push(nextId);
  }
  if (followUps.length) await pull(followUps);

  const buses = [];
  for (const rows of sightings.values()) {
    const sample = rows[0];
    const dir = directions.find((item) => item.direction === sample.directionId);
    const here = dir ? dir.here : -1;
    const atHere = here >= 0 && rows.some((row) => row.index === here);
    const nextId = rows.find((row) => Number.isFinite(row.nextId))?.nextId;
    const next = Number.isFinite(nextId) ? byId.get(nextId) : null;
    const nextOnRoute = next && next.direction === sample.directionId ? next : null;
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
        if (!after.length) continue;
        stationId = after[0].queriedId;
        meters = after[0].meters;
        seconds = after[0].seconds;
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

    const currentId = rows.find((row) => Number.isFinite(row.currentId))?.currentId;
    buses.push({
      BienKiemSoat: sample.plate,
      Fleet: code,
      FleetCode: sample.name,
      PartRemained: meters,
      TimeRemained: seconds,
      directionId: sample.directionId,
      stationId: Number.isFinite(stationId) ? stationId : null,
      currentStationId: byId.has(currentId) ? currentId : null,
      routeId: sample.routeId,
      passed,
    });
  }
  return buses;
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

async function busDetail(stationId, routeId, busId) {
  const path = `/client/station/bus_detail?regionCode=${VINBUS_REGION}&stationId=${stationId}&routeId=${routeId}&busId=${encodeURIComponent(busId)}`;
  try {
    return await vinbusGet(path);
  } catch (error) {
    if (!/giới hạn/.test(error.message)) throw error;
    await delay(2200);
    return vinbusGet(path);
  }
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
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    try {
      places = clusterPlaces(await nearbyPlaces(lat, lng), stationId);
    } catch {
      nearbyFailed = true;
      places = [];
    }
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
  if (fleetKey) {
    for (const item of nearest) {
      if (String(item.fleet).toUpperCase() === fleetKey) continue;
      missed.push({
        plate: item.busId,
        fleet: item.fleet,
        name: item.name,
        stationId: item.stationId,
        routeId: item.routeId,
        direction: item.direction,
      });
    }
  }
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
  if (fleet) {
    try {
      const found = await fleetBusesOnRoute(fleet, lat, lng);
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
  shown.sort((a, b) => Number(a.seconds) - Number(b.seconds));
  const capped = wanted.size > nearest.length ? wanted.size : shown.length;
  return {
    lat: Number.isFinite(lat) ? lat : places[0]?.lat ?? null,
    lng: Number.isFinite(lng) ? lng : places[0]?.lng ?? null,
    total: Math.max(capped, shown.length),
    buses: shown,
    routes: await routeLines(lineItems),
    missed,
    failedStations,
    keepAll: nearbyFailed,
  };
}

function nudgeStop(lat, lng, index) {
  const angle = ((index * 137.5) * Math.PI) / 180;
  const meters = 22;
  const dLat = (meters * Math.cos(angle)) / 111320;
  const dLng = (meters * Math.sin(angle)) / (111320 * Math.cos((lat * Math.PI) / 180));
  return [lat + dLat, lng + dLng];
}

async function fleetBusesOnRoute(code, lat, lng) {
  const rows = await hanoiRouteList();
  const match = rows.find((row) => String(row.routeNo || "").toUpperCase() === code.toUpperCase());
  if (!match) return { vehicles: [], stops: new Map() };
  const detail = await routeGeometry(match.routeId);
  const vehicles = await routeVehicles(detail, code, lat, lng);
  const stops = new Map();
  for (const stop of Array.isArray(detail?.stations) ? detail.stations : []) {
    const stopLat = Number(stop.lat);
    const stopLng = Number(stop.lng);
    if (!Number.isFinite(stopLat) || !Number.isFinite(stopLng)) continue;
    stops.set(Number(stop.stationId), { lat: stopLat, lng: stopLng });
  }
  return { vehicles, stops };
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

const timbusFleets = new Map();

async function timbusSearchJson(body) {
  const upstream = await timbusPost("/Engine/Business/Search/action.ashx", body);
  try {
    return JSON.parse(upstream.text);
  } catch {
    throw new Error("Không đọc được dữ liệu tuyến timbus.vn.");
  }
}

async function timbusFleet(code) {
  const key = code.toUpperCase();
  if (timbusFleets.has(key)) return timbusFleets.get(key);
  const job = (async () => {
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
  })();
  timbusFleets.set(key, job);
  try {
    return await job;
  } catch (error) {
    timbusFleets.delete(key);
    throw error;
  }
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
  const fleet = await timbusFleet(code);
  if (!fleet) return [];
  const sides = [fleet.go, fleet.re].filter((stops) => stops.length);
  let chosen = sides.filter((stops) => sideContains(stops, cityIds, lat, lng));
  if (!chosen.length) chosen = sides;
  const terminals = [...new Map(chosen.map((stops) => [stops[0].id, stops[0]])).values()];
  const kept = new Map();
  for (const terminal of terminals) {
    const rows = await cachedTimbusArrivals(terminal.id).catch(() => []);
    for (const row of rows) {
      if (String(row.Fleet || "").toUpperCase() !== fleet.code) continue;
      const plate = plateKey(row.BienKiemSoat);
      if (!plate || scheduledPlate(row.BienKiemSoat)) continue;
      const seconds = Number(row.TimeRemained);
      const previous = kept.get(plate);
      if (previous && Number(previous.TimeRemained) <= seconds) continue;
      kept.set(plate, {
        BienKiemSoat: row.BienKiemSoat,
        Fleet: String(row.Fleet),
        FleetCode: `Về bến ${terminalName(terminal.name)}`,
        PartRemained: row.PartRemained,
        TimeRemained: row.TimeRemained,
        depot: true,
      });
    }
  }
  return [...kept.values()];
}

async function mergedArrivals(stationId, lat, lng, extraRoutes = []) {
  let places = [];
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    try {
      places = clusterPlaces(await nearbyPlaces(lat, lng), stationId);
    } catch {
      places = [];
    }
  }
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
    places,
    routes,
    dt,
    depot,
  };
}

const routeDetails = new Map();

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

async function routeGeometry(routeId) {
  if (routeDetails.has(routeId)) return routeDetails.get(routeId);
  const detail = await vinbusGet(
    `/client/route/detail?routeId=${routeId}&regionCode=${VINBUS_REGION}`
  );
  routeDetails.set(routeId, detail);
  return detail;
}

async function routeLines(buses) {
  const jobs = new Map();
  for (const bus of buses) {
    if (bus.routeId == null || bus.routeId === "") continue;
    const key = `${bus.routeId}|${bus.direction}`;
    if (!jobs.has(key)) {
      jobs.set(key, {
        routeId: bus.routeId,
        direction: bus.direction,
        fleet: bus.fleet,
        name: bus.name,
      });
    }
  }
  const byRoute = new Map();
  for (const job of jobs.values()) {
    if (!byRoute.has(job.routeId)) byRoute.set(job.routeId, []);
    byRoute.get(job.routeId).push(job);
  }
  const details = await pooled([...byRoute.keys()], 4, (routeId) =>
    routeGeometry(routeId).catch(() => null)
  );
  const routes = [];
  [...byRoute.keys()].forEach((routeId, index) => {
    const detail = details[index];
    for (const job of byRoute.get(routeId)) {
      const points = detail ? directionLine(detail, job.direction) : [];
      routes.push({
        routeId: job.routeId,
        fleet: job.fleet,
        name: detail?.routeName || job.name,
        direction: job.direction,
        points: points.length > 1 ? points : [],
        missing: points.length < 2,
      });
    }
  });
  return routes;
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

async function vinbusRoute(code, lat, lng) {
  const rows = await hanoiRouteList();
  const match = rows.find((row) => String(row.routeNo || "").toUpperCase() === code);
  if (!match) return null;
  let detail = routeDetails.get(match.routeId);
  if (!detail) {
    detail = await vinbusGet(
      `/client/route/detail?routeId=${match.routeId}&regionCode=${VINBUS_REGION}`
    );
    routeDetails.set(match.routeId, detail);
  }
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
  const vehicles = await routeVehicles(detail, code, lat, lng);
  return {
    code: detail.routeNo || code,
    name: detail.routeName || match.routeName || code,
    operationTime: detail.operationTime || "",
    headway: detail.headway ?? null,
    directions,
    vehicles,
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readQuery(reqUrl) {
  const q = reqUrl.searchParams;
  return {
    stationId: (q.get("stationId") || "").trim(),
    fleet: (q.get("fleet") || "").trim(),
    q: (q.get("q") || "").trim(),
  };
}

function fold(text) {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/gi, "d")
    .toLowerCase();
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
    if (reqUrl.pathname === "/api/arrivals") {
      const { stationId } = readQuery(reqUrl);
      const lat = Number(reqUrl.searchParams.get("lat"));
      const lng = Number(reqUrl.searchParams.get("lng"));
      const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
      if (!hasPoint && !/^\d+$/.test(stationId)) {
        sendJson(res, 400, { error: "Cần mã điểm dừng hoặc tọa độ." });
        return;
      }
      if (stationId && !/^\d+$/.test(stationId)) {
        sendJson(res, 400, { error: "Mã điểm dừng không hợp lệ." });
        return;
      }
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
      const { stationId } = readQuery(reqUrl);
      const lat = Number(reqUrl.searchParams.get("lat"));
      const lng = Number(reqUrl.searchParams.get("lng"));
      const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
      if (!hasPoint && !/^\d+$/.test(stationId)) {
        sendJson(res, 400, { error: "Cần mã điểm dừng hoặc tọa độ." });
        return;
      }
      if (stationId && !/^\d+$/.test(stationId)) {
        sendJson(res, 400, { error: "Mã điểm dừng không hợp lệ." });
        return;
      }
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

    if (reqUrl.pathname === "/api/vinbus") {
      const code = (reqUrl.searchParams.get("code") || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{2,10}$/.test(code)) {
        sendJson(res, 400, { error: "Mã tuyến VinBus không hợp lệ." });
        return;
      }
      const lat = Number(reqUrl.searchParams.get("lat"));
      const lng = Number(reqUrl.searchParams.get("lng"));
      const route = await vinbusRoute(code, lat, lng);
      if (!route) {
        sendJson(res, 404, { error: `Không có lộ trình VinBus cho tuyến ${code}.` });
        return;
      }
      sendJson(res, 200, route);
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
    console.log(`Bus stop checker: http://127.0.0.1:${PORT}`);
    console.log(proxy ? `Proxy: ${proxy.href}` : "Proxy: direct");
  });
}

module.exports = { clusterPlaces, samePlace };
