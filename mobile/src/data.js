// Dữ liệu cố định (điểm gộp, lộ trình) + phần lấy dữ liệu trực tiếp dùng chung với server.
import createLive from "../shared/lib/live";
import places from "../shared/public/places";
import { readCache, readFresh, writeCache, writeFresh } from "./cache";
import { serverJson, timbusPost, vinbusGet, vinbusPost } from "./net";

const { metersBetween, fold, searchEntries, isVinbusRoute, clusterPlaces, groupPlaces, MERGE_METERS } = places;
const DAY = 24 * 60 * 60 * 1000;
const TILE_DEG = 0.01;
const REGION = "hn";

// ---- Gói điểm dừng từ server: tải một lần, chỉ tải lại khi phiên bản đổi ----
let bundle = null;
let index = null;

function tileKey(lat, lng) {
  return `${Math.floor(lat / TILE_DEG)}_${Math.floor(lng / TILE_DEG)}`;
}

function vinbusPlace(station) {
  return {
    name: station.name,
    address: station.address || "",
    lat: station.lat,
    lng: station.lng,
    stationId: station.id,
    cityId: "",
    routes: station.routes,
    kind: station.routes.length && station.routes.every(isVinbusRoute) ? "vinbus" : "city",
  };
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

function setBundle(next) {
  const stops = new Map();
  const grid = new Map();
  const members = new Map();
  const loose = new Map();
  for (const stop of next.timbus) {
    stops.set(stop.id, stop);
    const key = tileKey(stop.lat, stop.lng);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(stop);
  }
  for (const station of next.vinbus || []) {
    const place = vinbusPlace(station);
    if (station.attach && stops.has(station.attach)) {
      if (!members.has(station.attach)) members.set(station.attach, []);
      members.get(station.attach).push(place);
    } else {
      const key = tileKey(station.lat, station.lng);
      if (!loose.has(key)) loose.set(key, []);
      loose.get(key).push(place);
    }
  }
  bundle = next;
  index = {
    stops,
    grid,
    members,
    loose,
    searchable: [
      ...next.timbus.map((stop) => ({ kind: "timbus", stop, folded: fold(stop.name) })),
      ...(next.vinbus || [])
        .filter((station) => !station.attach)
        .map((station) => ({ kind: "vinbus", stop: station, folded: fold(`${station.name} ${station.address}`) })),
    ],
  };
}

export function bundleReady() {
  return Boolean(index);
}

// Đọc gói đã lưu (nếu có) rồi hỏi server phiên bản mới. Trả true nếu đã có dữ liệu để dùng.
export async function loadBundle() {
  if (!index) {
    const cached = readCache("bundle");
    if (cached?.timbus?.length) setBundle(cached);
  }
  try {
    const { version } = await serverJson("/api/static/version");
    if (!bundle || bundle.version !== version) {
      const next = await serverJson("/api/static/stops");
      if (next?.timbus?.length) {
        setBundle(next);
        await writeCache("bundle", next);
      }
    }
  } catch (error) {
    if (!index) throw error;
  }
  return Boolean(index);
}

function nearestStop(lat, lng, maxMeters) {
  if (!index || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const row = Math.floor(lat / TILE_DEG);
  const col = Math.floor(lng / TILE_DEG);
  let best = null;
  let bestMeters = maxMeters;
  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      for (const stop of index.grid.get(`${row + dr}_${col + dc}`) || []) {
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

function looseAround(lat, lng, maxMeters) {
  const row = Math.floor(lat / TILE_DEG);
  const col = Math.floor(lng / TILE_DEG);
  const out = [];
  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      for (const place of index.loose.get(`${row + dr}_${col + dc}`) || []) {
        if (metersBetween(lat, lng, place.lat, place.lng) <= maxMeters) out.push(place);
      }
    }
  }
  return out;
}

// Các trạm gộp vào một điểm: điểm timbus + trạm VinBus gắn vào nó (giống /api/places của server).
export async function stopPlaces(stationId, lat, lng) {
  if (!index) return [];
  const id = /^\d+$/.test(String(stationId || "")) ? String(stationId) : "";
  const anchor = (id && index.stops.get(id)) || nearestStop(lat, lng, 20);
  if (anchor) return [timbusPlace(anchor), ...(index.members.get(anchor.id) || [])];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  return clusterPlaces(looseAround(lat, lng, MERGE_METERS), id);
}

// Điểm dừng (đã gộp) quanh một vị trí, gần trước.
export function stopsNear(lat, lng, maxMeters = 600, limit = 30) {
  if (!index) return [];
  const row = Math.floor(lat / TILE_DEG);
  const col = Math.floor(lng / TILE_DEG);
  const out = [];
  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      for (const stop of index.grid.get(`${row + dr}_${col + dc}`) || []) {
        const meters = metersBetween(lat, lng, stop.lat, stop.lng);
        if (meters <= maxMeters) out.push({ ...toStop(stop), meters: Math.round(meters) });
      }
      for (const group of groupPlaces(index.loose.get(`${row + dr}_${col + dc}`) || [])) {
        const meters = metersBetween(lat, lng, group.lat, group.lng);
        if (meters <= maxMeters) {
          out.push({ ...groupStop(group), meters: Math.round(meters) });
        }
      }
    }
  }
  return out.sort((a, b) => a.meters - b.meters).slice(0, limit);
}

// Điểm dừng (đã gộp) trong khung nhìn bản đồ [tây, nam, đông, bắc]; fleets: chỉ điểm có một trong các tuyến này.
export function stopsInBounds(bounds, fleets = [], limit = 400) {
  if (!index || !Array.isArray(bounds)) return [];
  const [west, south, east, north] = bounds.map(Number);
  const rows = [Math.floor(south / TILE_DEG), Math.floor(north / TILE_DEG)];
  const cols = [Math.floor(west / TILE_DEG), Math.floor(east / TILE_DEG)];
  if ((rows[1] - rows[0] + 1) * (cols[1] - cols[0] + 1) > 36) return [];
  const want = new Set((fleets || []).map((code) => String(code).toUpperCase()));
  const inside = (lat, lng) => lat >= south && lat <= north && lng >= west && lng <= east;
  const onFleet = (routes) => !want.size || routes.some((code) => want.has(String(code).toUpperCase()));
  const out = [];
  for (let row = rows[0]; row <= rows[1]; row += 1) {
    for (let col = cols[0]; col <= cols[1]; col += 1) {
      for (const stop of index.grid.get(`${row}_${col}`) || []) {
        if (!inside(stop.lat, stop.lng)) continue;
        const item = toStop(stop);
        if (onFleet(item.routes)) out.push(item);
      }
      for (const group of groupPlaces(index.loose.get(`${row}_${col}`) || [])) {
        if (!inside(group.lat, group.lng)) continue;
        const item = groupStop(group);
        if (onFleet(item.routes)) out.push(item);
      }
      if (out.length >= limit) return out.slice(0, limit);
    }
  }
  return out;
}

function toStop(stop) {
  const vinbusRoutes = (index.members.get(stop.id) || []).flatMap((place) => place.routes);
  const routes = [...new Set([...stop.routes, ...vinbusRoutes])].sort((a, b) =>
    a.localeCompare(b, "vi", { numeric: true })
  );
  return { id: stop.id, name: stop.name, address: "", lat: stop.lat, lng: stop.lng, routes };
}

function groupStop(group) {
  return {
    id: group.id || "",
    name: group.name,
    address: group.address || "",
    lat: group.lat,
    lng: group.lng,
    routes: group.routes,
  };
}

// Một điểm timbus theo mã (cho link /stop/36); null nếu chưa tải gói hoặc không có.
export function stopById(id) {
  if (!index) return null;
  const key = String(id);
  const entry = index.searchable.find((item) => item.kind === "timbus" && String(item.stop.id) === key);
  return entry ? toStop(entry.stop) : null;
}

// Tìm điểm theo tên (không dấu), trong máy.
export function searchStops(query, limit = 40) {
  if (!index) return [];
  const hits = [];
  // Không giới hạn ở đây: xếp theo tên trong cùng hạng rồi mới cắt.
  for (const { entry, rank } of searchEntries(index.searchable, query, (item) => item.folded, Infinity)) {
    const stop =
      entry.kind === "timbus"
        ? toStop(entry.stop)
        : {
            id: "",
            name: entry.stop.name,
            address: entry.stop.address || "",
            lat: entry.stop.lat,
            lng: entry.stop.lng,
            routes: entry.stop.routes,
          };
    hits.push({ rank, stop });
  }
  hits.sort((a, b) => a.rank - b.rank || a.stop.name.localeCompare(b.stop.name, "vi"));
  return hits.slice(0, limit).map((hit) => hit.stop);
}

// ---- Dữ liệu tuyến: hỏi thẳng nguồn, giữ trong máy 1 ngày ----
const memo = new Map();

function remembered(name, maxAge, load) {
  const hit = memo.get(name);
  if (hit && Date.now() - hit.at < maxAge) return hit.value;
  const { value: saved, fresh } = readFresh(name, maxAge);
  if (saved != null && fresh) {
    const value = Promise.resolve(saved);
    memo.set(name, { at: Date.now(), value });
    return value;
  }
  const value = load()
    .then((result) => {
      writeFresh(name, result);
      return result;
    })
    .catch((error) => {
      memo.delete(name);
      if (saved != null) return saved; // nguồn lỗi: dùng bản cũ
      throw error;
    });
  memo.set(name, { at: Date.now(), value });
  return value;
}

export function routeGeometry(routeId) {
  return remembered(`vinbus-route-${routeId}`, DAY, async () => {
    const detail = await vinbusGet(
      `/client/route/detail?routeId=${encodeURIComponent(routeId)}&regionCode=${REGION}`
    );
    if (!detail || typeof detail !== "object") throw new Error("Không đọc được lộ trình VinBus.");
    return detail;
  });
}

function routeList() {
  return remembered("vinbus-routes", DAY, async () => {
    const rows = await vinbusGet(`/client/route/list?regionCode=${REGION}`);
    if (!Array.isArray(rows)) throw new Error("Danh sách tuyến VinBus không hợp lệ.");
    return rows;
  });
}

export async function findVinbusRoute(code) {
  const rows = await routeList();
  return rows.find((row) => String(row.routeNo || "").toUpperCase() === String(code).toUpperCase()) || null;
}

async function timbusSearchJson(body) {
  const upstream = await timbusPost("/Engine/Business/Search/action.ashx", body);
  try {
    return JSON.parse(upstream.text);
  } catch {
    throw new Error("Không đọc được dữ liệu tuyến timbus.vn.");
  }
}

export function timbusFleet(code) {
  const key = String(code).toUpperCase();
  return remembered(`timbus-fleet-${key}`, DAY, async () => {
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

export const live = createLive({
  region: REGION,
  vinbusGet,
  vinbusPost,
  timbusPost,
  stopPlaces,
  routeGeometry,
  timbusFleet,
  findVinbusRoute,
});
