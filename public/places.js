// Quy tắc gộp điểm dừng: dùng chung cho server (require) và trình duyệt (window.BusPlaces).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BusPlaces = api;
})(typeof self !== "undefined" ? self : this, function () {
  const MERGE_METERS = 70;
  const VINBUS_ROUTE = /^(E\d|OCT|GRP|HP\d|BRT)/i;

  const ADDRESS_NOISE = new Set([
    "tttm", "trung", "tam", "thuong", "mai",
    "center", "centre", "tower", "towers", "building", "plaza",
    "tuyen", "xe", "buyt", "diem", "dung",
    "so", "nha", "cho", "gan", "truoc", "sau", "bien", "toa",
    "va", "tai", "cua",
  ]);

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

  function fold(text) {
    return String(text || "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/đ/gi, "d")
      .toLowerCase();
  }

  // ---- Tìm điểm theo tên ----
  // Bỏ dấu, không phân biệt khoảng trắng ("smartcity" khớp "Smart City" và ngược lại).
  // Khớp đủ mọi từ thì xếp trước; không điểm nào khớp đủ thì trả các điểm khớp được nhiều từ
  // "hiếm" nhất (vd "vincom smartcity" → điểm "Vinhomes Smart City", vì "smartcity" hiếm hơn "vincom").
  const SEARCH_SKIP = new Set([
    "tower", "towers", "building", "plaza", "center", "centre", "tttm", "mall", "mega",
    "diem", "dung", "tram", "xe", "buyt", "nha", "cho", "so", "duong", "pho",
  ]);
  const compactText = (text) => text.replace(/[^a-z0-9]/g, "");

  // entries: danh sách bất kỳ; textOf(entry) → tên đã fold. Trả về [{ entry, rank, partial }].
  function searchEntries(entries, query, textOf, limit = 40) {
    const want = fold(query).replace(/[^a-z0-9]+/g, " ").trim();
    const words = want.split(" ").filter(Boolean);
    if (!words.length) return [];
    const wantCompact = compactText(want);
    const full = [];
    const loose = [];
    const counts = new Map(words.map((word) => [word, 0]));
    for (const entry of entries) {
      const text = textOf(entry);
      const compact = compactText(text);
      const hits = words.filter((word) => text.includes(word) || compact.includes(word));
      if (!hits.length) continue;
      if (hits.length === words.length) {
        const rank = text.startsWith(want) || compact.startsWith(wantCompact) ? 0 : compact.includes(wantCompact) ? 1 : 2;
        full.push({ entry, rank, partial: false });
        continue;
      }
      for (const word of hits) counts.set(word, counts.get(word) + 1);
      if (!full.length) loose.push({ entry, hits });
    }
    if (full.length) return full.sort((a, b) => a.rank - b.rank).slice(0, limit);
    // Gần đúng: điểm theo độ hiếm của từ khớp; bỏ từ quá ngắn/từ chung chung.
    const weight = (word) =>
      word.length < 3 || SEARCH_SKIP.has(word) ? 0 : Math.log((entries.length + 1) / (counts.get(word) + 1)) + word.length / 10;
    const scored = loose
      .map(({ entry, hits }) => ({ entry, score: hits.reduce((sum, word) => sum + weight(word), 0) }))
      .filter((item) => item.score > 0);
    if (!scored.length) return [];
    const best = Math.max(...scored.map((item) => item.score));
    return scored
      .filter((item) => item.score >= best * 0.95)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ entry }) => ({ entry, rank: 3, partial: true }));
  }

  function isVinbusRoute(code) {
    return VINBUS_ROUTE.test(String(code || ""));
  }

  function foldAddress(text) {
    return fold(text)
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

  const SAME_SPOT_METERS = 15;

  function placeMeters(a, b) {
    const values = [a?.lat, a?.lng, b?.lat, b?.lng].map(Number);
    if (values.some((value) => !Number.isFinite(value))) return null;
    return metersBetween(values[0], values[1], values[2], values[3]);
  }

  function samePlace(anchor, place) {
    if (anchor.stationId && place.stationId && String(anchor.stationId) === String(place.stationId)) {
      return true;
    }
    const numberA = houseNumber(anchor);
    const numberB = houseNumber(place);
    // Số nhà khác chẵn/lẻ: hai bên đường.
    if (numberA != null && numberB != null && numberA % 2 !== numberB % 2) return false;
    // Cột trạm đứng cùng chỗ thì là một điểm, dù tên ghi khác nhau.
    const meters = placeMeters(anchor, place);
    if (meters != null && meters <= SAME_SPOT_METERS) return true;
    // Cùng địa chỉ có số nhà (vd "175-177 Giải Phóng") là cùng một phía.
    const addressA = foldAddress(anchor.address);
    if (addressA && /\d/.test(addressA) && addressA === foldAddress(place.address)) return true;
    if (isOpposite(anchor) !== isOpposite(place)) return false;
    return addressesSimilar(anchor, place);
  }

  // Các trạm trong bán kính MERGE_METERS quanh một điểm, gộp quanh trạm neo.
  function clusterPlaces(places, stationId) {
    if (!places.length) return [];
    const anchor =
      places.find((place) => place.cityId && String(place.cityId) === String(stationId)) || places[0];
    return places.filter((place) => samePlace(anchor, place));
  }

  // Gộp mọi trạm trong một vùng: mỗi nhóm có một trạm neo (ưu tiên trạm có mã timbus, nhiều tuyến),
  // các trạm còn lại cách neo <= MERGE_METERS và cùng phía, địa chỉ gần nhau.
  function groupPlaces(places) {
    const pending = places
      .filter((place) => Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng)))
      .slice()
      .sort(
        (a, b) =>
          (a.cityId ? 0 : 1) - (b.cityId ? 0 : 1) ||
          (b.routes || []).length - (a.routes || []).length ||
          Number(a.stationId) - Number(b.stationId)
      );
    const used = new Set();
    const groups = [];
    for (const anchor of pending) {
      if (used.has(anchor)) continue;
      used.add(anchor);
      const members = [anchor];
      for (const place of pending) {
        if (used.has(place)) continue;
        const meters = metersBetween(Number(anchor.lat), Number(anchor.lng), Number(place.lat), Number(place.lng));
        if (meters > MERGE_METERS || !samePlace(anchor, place)) continue;
        used.add(place);
        members.push(place);
      }
      const routes = [...new Set(members.flatMap((place) => place.routes || []))];
      groups.push({
        id: anchor.cityId || members.find((place) => place.cityId)?.cityId || "",
        name: anchor.name,
        address: anchor.address || "",
        lat: Number(anchor.lat),
        lng: Number(anchor.lng),
        routes,
        places: members,
      });
    }
    return groups;
  }

  return {
    MERGE_METERS,
    metersBetween,
    fold,
    searchEntries,
    isVinbusRoute,
    samePlace,
    clusterPlaces,
    groupPlaces,
  };
});
