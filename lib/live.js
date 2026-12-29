// Lấy dữ liệu trực tiếp (xe sắp tới, vị trí xe, tắc đường) từ timbus.vn và VinBus.
// Dùng chung cho server (Node) và app điện thoại (React Native): không dùng API riêng của Node.
// Việc gọi mạng, giải mã VinBus và dữ liệu cố định do nơi dùng truyền vào qua `io`:
//   vinbusGet(path), vinbusPost(path, fields)  -> dữ liệu VinBus đã giải mã; lỗi giới hạn tần suất
//                                                có chữ "giới hạn" trong message
//   timbusPost(path, formBody)                  -> { text }
//   stopPlaces(stationId, lat, lng)             -> các trạm gộp vào điểm (timbus + VinBus)
//   routeGeometry(routeId)                      -> chi tiết lộ trình VinBus
//   timbusFleet(code)                           -> { code, go: [...], re: [...] } hoặc null
//   findVinbusRoute(code)                       -> dòng tuyến VinBus hoặc null
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("../public/places.js"));
  else root.BusLive = factory(root.BusPlaces);
})(typeof self !== "undefined" ? self : this, function (places) {
  const { metersBetween } = places;

  return function createLive(io) {
  const VINBUS_REGION = io.region || "hn";
  const { vinbusGet, vinbusPost, timbusPost, stopPlaces, routeGeometry, timbusFleet, findVinbusRoute } = io;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // timbus.vn hay bị 504/treo: khi lỗi thì bật "cầu dao" 60 giây để lần tải bản đồ sau không phải
  // chờ hết timeout cho từng điểm (vẫn còn xe GPS của VinBus). Đọc được JSON một lần là mở lại.
  let timbusDownUntil = 0;
  const TIMBUS_DOWN_MS = 60000;

  async function timbusArrivals(stationId) {
    if (Date.now() < timbusDownUntil) return [];
    let upstream;
    try {
      upstream = await timbusPost(
        "/Engine/Business/Vehicle/action.ashx",
        `act=partremained&State=true&StationID=${stationId}&FleetOver=`,
        7000
      );
    } catch (error) {
      timbusDownUntil = Date.now() + TIMBUS_DOWN_MS; // treo/timeout: coi như đang hỏng
      throw error;
    }
    let data;
    try {
      data = JSON.parse(upstream.text);
    } catch (error) {
      // Trả trang lỗi (vd 504) thay vì JSON: bật cầu dao để không hỏi lại dồn dập.
      if (upstream.status >= 500) timbusDownUntil = Date.now() + TIMBUS_DOWN_MS;
      throw error;
    }
    timbusDownUntil = 0; // timbus đã phản hồi JSON: mở lại cầu dao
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

  // Vị trí GPS một xe. GPS VinBus chỉ đổi mỗi 30–90 giây (vị trí sát thời gian thực lấy từ
  // timbus ở freshenFromTimbus), nên giữ 25 giây: mỗi lần làm mới bản đồ không hỏi lại ~24 xe.
  // VinBus báo giới hạn tần suất thì ngừng hỏi vài giây và dùng vị trí tốt gần nhất của xe
  // (đánh dấu stale) thay vì chờ rồi hỏi lại từng xe — trước đây làm một lần tải mất ~25 giây.
  const DETAIL_TTL = 25000;
  const DETAIL_KEEP = 3 * 60 * 1000;
  const DETAIL_COOLDOWN = 5000;
  const busDetailCache = new Map();
  const lastDetail = new Map();
  let detailLimitedUntil = 0;

  // GPS VinBus tự nó chỉ đổi 30–90 giây một lần: vị trí giữ lại chưa quá 60 giây cũng mới như
  // hỏi lại, nên không đánh dấu "cũ" (mờ) — trước đây mở bản đồ lúc VinBus đang chặn là cả loạt
  // xe hiện mờ dù vị trí vừa lấy nửa phút trước. kept: để lần sau vẫn hỏi lại VinBus.
  const KEPT_FRESH = 60000;

  function keptDetail(busId) {
    const old = lastDetail.get(plateKey(busId));
    if (!old) return null;
    const age = Date.now() - old.at;
    return age < DETAIL_KEEP ? { ...old.value, kept: true, stale: age > KEPT_FRESH } : null;
  }

  function busDetail(stationId, routeId, busId) {
    const key = `${stationId}|${routeId}|${busId}`;
    const hit = busDetailCache.get(key);
    if (hit && Date.now() - hit.at < DETAIL_TTL) return hit.value;
    if (Date.now() < detailLimitedUntil) {
      const old = keptDetail(busId);
      return old ? Promise.resolve(old) : Promise.reject(new Error("VinBus đang giới hạn tần suất."));
    }
    const path = `/client/station/bus_detail?regionCode=${VINBUS_REGION}&stationId=${stationId}&routeId=${routeId}&busId=${encodeURIComponent(busId)}`;
    const value = vinbusGet(path).then(
      (detail) => {
        if (detail && Number.isFinite(Number(detail.lat)) && Number.isFinite(Number(detail.lng))) {
          if (lastDetail.size > 3000) lastDetail.clear();
          lastDetail.set(plateKey(busId), { at: Date.now(), value: detail });
        }
        return detail;
      },
      (error) => {
        if (/giới hạn/.test(error.message)) detailLimitedUntil = Date.now() + DETAIL_COOLDOWN;
        const old = keptDetail(busId);
        if (old) return old;
        throw error;
      }
    );
    if (busDetailCache.size > 2000) busDetailCache.clear();
    busDetailCache.set(key, { at: Date.now(), value });
    // Lỗi hoặc chỉ có vị trí cũ: không giữ trong bộ đệm, lần sau hỏi lại.
    const drop = () => {
      if (busDetailCache.get(key)?.value === value) busDetailCache.delete(key);
    };
    value.then((detail) => detail?.kept && drop(), drop);
    return value;
  }

  // Chờ các yêu cầu tới hạn chót; quá hạn thì dùng vị trí cũ của xe (hoặc null).
  function detailsBefore(items, limit, deadline, fetch) {
    const timer = new Promise((resolve) => setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now())));
    return pooled(items, limit, async (item) => {
      if (Date.now() >= deadline) return keptDetail(item.plate);
      const result = await Promise.race([fetch(item).catch(() => null), timer]);
      return result === TIMED_OUT ? keptDetail(item.plate) : result;
    });
  }
  const TIMED_OUT = Symbol("timeout");
  const DETAIL_DEADLINE = 8000;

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
    // Gọi chỉ bằng mã điểm (không kèm toạ độ): lấy toạ độ của chính điểm để còn neo trạm lộ trình
    // (nếu không, xe timbus suy từ lộ trình sẽ không đặt được).
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && places.length) {
      const self = places.find((place) => String(place.stationId) === String(stationId)) || places[0];
      if (self && Number.isFinite(Number(self.lat)) && Number.isFinite(Number(self.lng))) {
        lat = Number(self.lat);
        lng = Number(self.lng);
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
    const deadline = Date.now() + DETAIL_DEADLINE;
    const details = await detailsBefore(
      gpsItems.map((item) => ({ ...item, plate: item.busId })),
      // Hỏi dồn 6 xe một lúc hay bị VinBus chặn (429) → cả loạt xe phải dùng vị trí giữ lại.
      fleetKey ? 3 : 4,
      deadline,
      (item) => busDetail(item.stationId, item.routeId, item.busId)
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
        stale: Boolean(detail.stale),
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
        const extraDetails = await detailsBefore(
          pending.map((bus) => ({ ...bus, plate: bus.BienKiemSoat })),
          3,
          Math.max(deadline, Date.now() + 4000),
          (bus) => busDetail(bus.stationId, bus.routeId, bus.BienKiemSoat)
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
            stale: !approx && Boolean(detail?.stale),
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
    // Thêm xe timbus đang tới điểm mà VinBus không theo dõi GPS (tuyến Transerco: 23, 31, 35A…).
    const have = new Set(shown.map((bus) => plateKey(bus.plate)));
    const timbusExtra = await timbusMapBuses(stationId, lat, lng, have, fleetKey).catch(() => []);
    for (const bus of timbusExtra) {
      shown.push(bus);
      // Để client vẽ cả đường tuyến (line) cho tuyến timbus, không chỉ chấm xe.
      lineItems.push({ routeId: bus.routeId, direction: bus.direction, fleet: bus.fleet, name: bus.name });
    }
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
    let line = [];
    for (let index = 1; index <= here; index += 1) {
      for (const point of parsePathPoints(stops[index].pathPoints)) {
        const last = line[line.length - 1];
        if (!last || last[0] !== point[0] || last[1] !== point[1]) line.push(point);
      }
    }
    // Lộ trình không có đường chi tiết (vd tuyến Transerco: VinBus chỉ có toạ độ trạm): nối thẳng trạm.
    if (line.length < 2) {
      line = [];
      for (let index = 0; index <= here; index += 1) {
        const point = [Number(stops[index].lat), Number(stops[index].lng)];
        if (Number.isFinite(point[0]) && Number.isFinite(point[1])) line.push(point);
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

  // Đặt xe theo dòng timbus của nó tại trạm (lat,lng) thuộc chiều `direction`; true nếu đã đặt.
  function applyTimbus(bus, rows, detail, direction, lat, lng) {
    const row = rows.find((item) => plateKey(item.BienKiemSoat) === plateKey(bus.plate));
    const meters = Number(row?.PartRemained);
    if (!row || !Number.isFinite(meters) || meters < 0 || meters > 20000) return false;
    if (String(row.Fleet || "").toUpperCase() !== String(bus.fleet || "").toUpperCase()) return false;
    const spot = placeAlongRoute(detail, direction, lat, lng, meters);
    if (!spot) return false;
    // Lệch quá xa GPS (sai chiều/sai đường) thì giữ GPS.
    if (!bus.approx && metersBetween(spot.lat, spot.lng, bus.lat, bus.lng) > 2500) return false;
    bus.lat = spot.lat;
    bus.lng = spot.lng;
    bus.deg = spot.deg;
    bus.meters = Math.round(meters);
    if (Number.isFinite(Number(row.TimeRemained))) bus.seconds = Number(row.TimeRemained);
    bus.approx = false;
    bus.stale = false; // timbus vừa xác nhận vị trí
    bus.source = "timbus";
    return true;
  }

  async function freshenFromTimbus(buses, stationId, lat, lng) {
    if (!buses.length) return;
    // Xe đang tới điểm đang xem: timbus tại chính điểm này.
    if (/^\d+$/.test(String(stationId || ""))) {
      const rows = await freshTimbusArrivals(stationId).catch(() => []);
      await pooled(buses, 4, async (bus) => {
        if (bus.passed || bus.routeId == null) return;
        const detail = await routeGeometry(bus.routeId).catch(() => null);
        applyTimbus(bus, rows, detail, bus.direction, lat, lng);
      });
    }
    // Xe còn lại (đã qua điểm, chiều ngược…): timbus tại trạm phía trước của xe.
    const rest = buses.filter(
      (bus) => bus.source !== "timbus" && bus.routeId != null && Number.isFinite(Number(bus.stationId))
    );
    await pooled(rest, 4, async (bus) => {
      const detail = await routeGeometry(bus.routeId).catch(() => null);
      const stations = Array.isArray(detail?.stations) ? detail.stations : [];
      const id = Number(bus.stationId);
      const stop =
        stations.find((item) => Number(item.stationId) === id && item.stationDirection === Number(bus.direction)) ||
        stations.find((item) => Number(item.stationId) === id);
      if (!stop || !bus.fleet) return;
      const stopLat = Number(stop.lat);
      const stopLng = Number(stop.lng);
      const fleet = await timbusFleet(String(bus.fleet || "")).catch(() => null);
      if (!fleet || !Number.isFinite(stopLat) || !Number.isFinite(stopLng)) return;
      const near = [...new Map([...fleet.go, ...fleet.re].map((item) => [item.id, item])).values()]
        .map((item) => ({ item, meters: metersBetween(stopLat, stopLng, item.lat, item.lng) }))
        .filter((entry) => entry.meters <= 150)
        .sort((a, b) => a.meters - b.meters)
        .slice(0, 2);
      for (const { item } of near) {
        const rows = await freshTimbusArrivals(item.id).catch(() => []);
        if (applyTimbus(bus, rows, detail, stop.stationDirection, stopLat, stopLng)) return;
      }
    });
  }

  // Chế độ xem bản đồ (không chỉ 1 tuyến): thêm xe timbus đang tới điểm vào bản đồ.
  // Giờ xe timbus (partremained) chạy tốt kể cả khi tìm kiếm timbus hỏng; lộ trình lấy từ VinBus
  // (đã cache, không hỏi thêm xe VinBus) rồi lùi đúng quãng còn lại để ra vị trí — như app timbus.
  async function timbusMapBuses(stationId, lat, lng, have, fleetKey) {
    if (!/^\d+$/.test(String(stationId || ""))) return [];
    const rows = await freshTimbusArrivals(stationId).catch(() => []);
    if (!Array.isArray(rows) || !rows.length) return [];
    const byCode = new Map();
    for (const row of rows) {
      const plate = plateKey(row.BienKiemSoat);
      if (!plate || have.has(plate) || scheduledPlate(row.BienKiemSoat)) continue;
      const code = String(row.Fleet || "").toUpperCase();
      if (!code || (fleetKey && code !== fleetKey)) continue;
      const meters = Number(row.PartRemained);
      if (!Number.isFinite(meters) || meters < 0 || meters > 20000) continue;
      if (!byCode.has(code)) byCode.set(code, []);
      byCode.get(code).push(row);
    }
    if (!byCode.size) return [];
    const out = [];
    await pooled([...byCode.keys()], 4, async (code) => {
      const match = await findVinbusRoute(code).catch(() => null);
      if (!match) return;
      const detail = await routeGeometry(match.routeId).catch(() => null);
      const stations = Array.isArray(detail?.stations) ? detail.stations : [];
      if (!stations.length) return;
      // Chiều đi qua điểm = chiều có trạm gần (lat,lng) nhất (và không phải trạm đầu bến).
      let dir = null;
      let dirMeters = Infinity;
      for (const d of [0, 1]) {
        const stops = stations
          .filter((stop) => stop.stationDirection === d)
          .sort((a, b) => a.stationOrder - b.stationOrder);
        const here = anchorIndex(stops, lat, lng);
        if (here <= 0) continue;
        const meters = metersBetween(lat, lng, Number(stops[here].lat), Number(stops[here].lng));
        if (Number.isFinite(meters) && meters < dirMeters) {
          dirMeters = meters;
          dir = d;
        }
      }
      if (dir == null) return;
      for (const row of byCode.get(code)) {
        const plate = plateKey(row.BienKiemSoat);
        if (have.has(plate)) continue;
        const spot = placeAlongRoute(detail, dir, lat, lng, Number(row.PartRemained));
        if (!spot) continue;
        have.add(plate);
        out.push({
          plate: row.BienKiemSoat,
          fleet: code,
          name: row.FleetCode || code,
          lat: spot.lat,
          lng: spot.lng,
          deg: spot.deg,
          speed: Number(row.Speed) > 0 ? Math.round(Number(row.Speed)) : 0,
          meters: Math.round(Number(row.PartRemained)),
          seconds: Number.isFinite(Number(row.TimeRemained)) ? Number(row.TimeRemained) : null,
          stationId,
          routeId: match.routeId,
          direction: dir,
          source: "timbus",
          approx: false,
          stale: false,
        });
      }
    });
    return out;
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

  // opts.depot = false: bỏ phần xe về bến (tìm đường chỉ cần xe đang tới).
  // Bộ nhớ đệm "xe về bến" theo điểm: arrivals trả bản gần nhất ngay, phần tính mới (hỏi nhiều tuyến
  // qua VinBus/timbus, hay chậm) chạy ở nền rồi cập nhật cache cho lần sau. Nhờ đó arrivals không treo.
  const depotCache = new Map(); // key -> { at, depot }
  const depotJobs = new Map(); // key -> Promise đang chạy (dedup theo điểm)
  const DEPOT_TTL = 25000; // bản cache còn dùng được ~25s (gần một nhịp làm mới)
  const DEPOT_MAX_WAIT = 2000; // chờ bản mới tối đa 2s; chưa kịp thì trả cache, job chạy nốt

  function refreshDepot(key, idle, cityIds, lat, lng) {
    let job = depotJobs.get(key);
    if (job) return job; // đã có lượt tính cho điểm này, dùng chung
    job = (async () => {
      try {
        const batches = await pooled(idle, 4, (code) =>
          depotBuses(code, cityIds, lat, lng).catch(() => [])
        );
        const depot = batches.flat().sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
        if (depotCache.size > 400) {
          for (const [k, v] of depotCache) {
            if (Date.now() - v.at > DEPOT_TTL * 4) depotCache.delete(k);
          }
        }
        depotCache.set(key, { at: Date.now(), depot });
        return depot;
      } catch {
        return [];
      } finally {
        depotJobs.delete(key);
      }
    })();
    depotJobs.set(key, job);
    return job;
  }

  async function mergedArrivals(stationId, lat, lng, extraRoutes = [], opts = {}) {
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
    if (opts.depot === false) return { success: true, dt, depot: [] };
    const served = new Set(dt.map((bus) => String(bus.Fleet || "").toUpperCase()));
    const idle = [
      ...new Set([...routes, ...extraRoutes].map((code) => String(code).toUpperCase())),
    ].filter((code) => code && !served.has(code));
    // Trả bản "xe về bến" gần nhất ngay. Quá cũ/chưa có thì tính mới và chờ một chút để kịp dùng luôn;
    // sắp cũ thì làm mới ở nền (không chờ) cho lần sau. Danh sách xe sắp tới (dt) luôn trả, không phụ thuộc.
    const depotKey = `${stationId || ""}|${Number(lat).toFixed(4)}|${Number(lng).toFixed(4)}`;
    const maxWait = typeof opts.depotDeadline === "number" ? opts.depotDeadline : DEPOT_MAX_WAIT;
    const cached = depotCache.get(depotKey);
    const age = cached ? Date.now() - cached.at : Infinity;
    let depot = cached ? cached.depot : [];
    if (age >= DEPOT_TTL) {
      const job = refreshDepot(depotKey, idle, cityIds, lat, lng);
      const quick = await Promise.race([job, delay(maxWait).then(() => null)]);
      if (Array.isArray(quick)) depot = quick;
    } else if (age >= DEPOT_TTL / 2) {
      refreshDepot(depotKey, idle, cityIds, lat, lng); // làm mới nền cho lần sau, không chờ
    }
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
  async function vinbusVehicles(code, lat, lng) {
    const found = await fleetLive(code, lat, lng);
    if (!found) return null;
    return { code, vehicles: found.buses, live: found.live, traffic: found.traffic || null };
  }

  return {
    mergedArrivals,
    depotBuses,
    mapBuses,
    vinbusVehicles,
    fleetLive,
    routeShape,
    directionLine,
    parsePathPoints,
    pooled,
    plateKey,
    scheduledPlate,
    timbusArrivals,
    dedupeBuses,
  };
  };
});
