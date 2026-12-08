import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import { live, loadBundle, searchStops, stopsNear } from "./src/data";
import { clock, formatMeters, formatPlate, formatSeconds, sortRoutes } from "./src/format";
import { colors } from "./src/theme";
import MapScreen from "./src/MapScreen";
import { SERVER } from "./src/net";
import { installNetLog } from "./src/netlog";
import NetworkLog from "./src/NetworkLog";

// Ghi lại mọi request ngay từ đầu (xem ở nút "Mạng" trên đầu màn hình).
installNetLog();

const REFRESH_MS = 15000;
const STOP_KEY = "bus-stop";
const FAVORITES_KEY = "bus-favorites";

const TITLES = {
  arrivals: "Xe sắp tới điểm dừng",
  map: "Xe trên bản đồ",
  search: "Tìm điểm dừng",
  favorites: "Điểm đã lưu",
  network: "Nhật ký mạng",
};

const sameStop = (a, b) =>
  Boolean(a && b) &&
  (a.id && b.id ? a.id === b.id : a.name === b.name && Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lng - b.lng) < 1e-5);

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const [ready, setReady] = useState(false);
  const [bundleError, setBundleError] = useState("");
  const [tab, showTab] = useState("arrivals");
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // Các màn đã đi qua: nút Back của Android quay lại màn trước thay vì tắt app.
  const history = useRef([]);
  const setTab = useCallback((next) => {
    const current = tabRef.current;
    if (next === current) return;
    history.current = [...history.current.filter((item) => item !== next && item !== current), current].slice(-10);
    showTab(next);
  }, []);
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      const previous = history.current.pop();
      if (previous) {
        showTab(previous);
        return true;
      }
      if (tabRef.current !== "arrivals") {
        showTab("arrivals");
        return true;
      }
      return false; // đang ở màn đầu: thoát app như thường
    });
    return () => sub.remove();
  }, []);
  const [stop, setStop] = useState(null);
  const [favorites, setFavorites] = useState([]);
  const [mapFocus, setMapFocus] = useState(null); // { fleet, plate } từ màn Xe sắp tới

  useEffect(() => {
    // Máy chủ miễn phí ngủ khi không ai dùng: đánh thức ngay khi mở app, tới lúc mở Bản đồ là sẵn.
    fetch(`${SERVER}/`, { method: "HEAD" }).catch(() => {});
    (async () => {
      try {
        const [savedStop, savedFavorites] = await Promise.all([
          AsyncStorage.getItem(STOP_KEY),
          AsyncStorage.getItem(FAVORITES_KEY),
        ]);
        if (savedStop) setStop(JSON.parse(savedStop));
        if (savedFavorites) setFavorites(JSON.parse(savedFavorites));
      } catch {}
    })();
    loadBundle()
      .then(() => setReady(true))
      .catch((error) => setBundleError(error.message || "Không tải được danh sách điểm dừng."));
  }, []);

  const openMap = useCallback((fleet = "", plate = "") => {
    setMapFocus({ fleet, plate });
    setTab("map");
  }, []);

  const chooseStop = useCallback((next) => {
    setStop(next);
    setMapFocus(null);
    setTab("arrivals");
    AsyncStorage.setItem(STOP_KEY, JSON.stringify(next)).catch(() => {});
  }, []);

  const toggleFavorite = useCallback((target) => {
    setFavorites((list) => {
      const next = list.some((item) => sameStop(item, target))
        ? list.filter((item) => !sameStop(item, target))
        : [...list, target];
      AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);

  const isFavorite = stop ? favorites.some((item) => sameStop(item, stop)) : false;

  return (
    <SafeAreaView style={styles.screen} edges={["top", "left", "right", "bottom"]}>
      <StatusBar style="dark" />
      <View style={[styles.header, styles.headerRow]}>
        <View style={{ flex: 1 }}>
          <Text style={styles.kicker}>HANOI BUS RACE</Text>
          <Text style={styles.title}>{TITLES[tab]}</Text>
        </View>
        <Pressable
          onPress={() => setTab("network")}
          style={[styles.netButton, tab === "network" && styles.netButtonActive]}
          accessibilityLabel="Nhật ký mạng"
        >
          <Text style={[styles.netButtonText, tab === "network" && styles.tabTextActive]}>Mạng</Text>
        </Pressable>
      </View>
      <View style={styles.body}>
        {tab === "arrivals" && (
          <Arrivals
            stop={stop}
            isFavorite={isFavorite}
            onFavorite={() => stop && toggleFavorite(stop)}
            onSearch={() => setTab("search")}
            onMap={openMap}
          />
        )}
        {tab === "map" && (
          <MapScreen stop={stop} focus={mapFocus} onFocusDone={() => setMapFocus(null)} onPickStop={chooseStop} />
        )}
        {tab === "search" && (
          <Search ready={ready} error={bundleError} onPick={chooseStop} />
        )}
        {tab === "favorites" && (
          <Favorites list={favorites} current={stop} onPick={chooseStop} onRemove={toggleFavorite} />
        )}
        {tab === "network" && <NetworkLog />}
      </View>
      <View style={styles.tabs}>
        <TabButton label="Xe sắp tới" active={tab === "arrivals"} onPress={() => setTab("arrivals")} />
        <TabButton label="Bản đồ" active={tab === "map"} onPress={() => setTab("map")} />
        <TabButton label="Tìm điểm" active={tab === "search"} onPress={() => setTab("search")} />
        <TabButton label={`Yêu thích (${favorites.length})`} active={tab === "favorites"} onPress={() => setTab("favorites")} />
      </View>
    </SafeAreaView>
  );
}

function TabButton({ label, active, onPress }) {
  return (
    <Pressable onPress={onPress} style={[styles.tab, active && styles.tabActive]} accessibilityRole="tab" accessibilityState={{ selected: active }}>
      <Text style={[styles.tabText, active && styles.tabTextActive]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

// ---- Xe sắp tới ----
function groupByFleet(rows) {
  const groups = new Map();
  for (const bus of rows) {
    const key = String(bus.Fleet || "?");
    if (!groups.has(key)) groups.set(key, { fleet: key, name: bus.FleetCode || key, buses: [] });
    groups.get(key).buses.push(bus);
  }
  return [...groups.values()].sort(
    (a, b) => Number(a.buses[0].TimeRemained) - Number(b.buses[0].TimeRemained)
  );
}

function Arrivals({ stop, isFavorite, onFavorite, onSearch, onMap }) {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (!stop || busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const result = await live.mergedArrivals(stop.id || "", stop.lat, stop.lng, stop.routes || []);
      setData(result);
      setStatus(`${result.dt.length} xe · cập nhật ${clock()}`);
    } catch (error) {
      setStatus(error.message || "Không lấy được giờ xe.");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [stop]);

  useEffect(() => {
    setData(null);
    setFilter("");
    setStatus("");
    if (!stop) return undefined;
    load();
    let timer = setInterval(load, REFRESH_MS);
    const sub = AppState.addEventListener("change", (state) => {
      clearInterval(timer);
      if (state === "active") {
        load();
        timer = setInterval(load, REFRESH_MS);
      }
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [stop, load]);

  const routes = useMemo(() => sortRoutes(stop?.routes || []), [stop]);
  const rows = useMemo(
    () => (data?.dt || []).filter((bus) => !filter || String(bus.Fleet).toUpperCase() === filter),
    [data, filter]
  );
  const depot = useMemo(
    () => (data?.depot || []).filter((bus) => !filter || String(bus.Fleet).toUpperCase() === filter),
    [data, filter]
  );

  if (!stop) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>Chưa chọn điểm dừng.</Text>
        <Pressable style={styles.primary} onPress={onSearch}>
          <Text style={styles.primaryText}>Tìm điểm dừng</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={styles.scroll}
      refreshControl={<RefreshControl refreshing={loading && Boolean(data)} onRefresh={load} />}
    >
      <View style={styles.card}>
        <View style={styles.stopHead}>
          <View style={{ flex: 1 }}>
            {stop.address ? <Text style={styles.muted}>{stop.address}</Text> : null}
            <Text style={styles.stopName}>{stop.name}</Text>
            <Text style={styles.muted}>{stop.id ? `Mã ${stop.id}` : "Trạm VinBus"}</Text>
          </View>
          <Pressable onPress={onFavorite} style={[styles.iconButton, isFavorite && styles.iconButtonOn]} accessibilityLabel={isFavorite ? "Bỏ lưu điểm" : "Lưu điểm"}>
            <Text style={styles.iconText}>{isFavorite ? "★" : "☆"}</Text>
          </Pressable>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
          <Chip label="Tất cả" active={!filter} onPress={() => setFilter("")} />
          {routes.map((code) => (
            <Chip key={code} label={code} active={filter === code.toUpperCase()} onPress={() => setFilter(filter === code.toUpperCase() ? "" : code.toUpperCase())} />
          ))}
        </ScrollView>
        <Text style={styles.status}>{loading && !data ? "Đang cập nhật…" : status}</Text>
      </View>

      {!data && loading ? <ActivityIndicator style={{ marginTop: 24 }} color={colors.ink} /> : null}
      {data && !rows.length ? (
        <Text style={styles.note}>
          {filter ? `Không có xe tuyến ${filter} sắp tới điểm này.` : "Chưa có xe nào sắp tới điểm này."}
        </Text>
      ) : null}
      {groupByFleet(rows).map((group) => (
        <FleetCard key={group.fleet} group={group} onMap={onMap} />
      ))}
      {depot.length ? (
        <View style={styles.depot}>
          <Text style={styles.depotTitle}>Xe sắp về bến — quay đầu sẽ qua điểm này</Text>
          {groupByFleet(depot).map((group) => (
            <FleetCard key={`depot-${group.fleet}`} group={group} onMap={onMap} />
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

function Chip({ label, active, onPress }) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, active && styles.chipActive]}>
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </Pressable>
  );
}

// Bấm đầu thẻ: xem cả tuyến trên bản đồ; bấm một xe: đưa bản đồ tới xe đó.
function FleetCard({ group, onMap }) {
  const first = group.buses[0];
  return (
    <View style={styles.fleet}>
      <Pressable
        onPress={() => onMap?.(group.fleet)}
        style={({ pressed }) => [styles.fleetHead, pressed && styles.pressed]}
        accessibilityLabel={`Xem tuyến ${group.fleet} trên bản đồ`}
      >
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{group.fleet}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.fleetName} numberOfLines={2}>
            {group.name}
          </Text>
          <Text style={styles.muted}>
            {group.buses.length} xe · gần nhất {formatSeconds(first.TimeRemained)}
          </Text>
        </View>
        <Text style={styles.mapLink}>Bản đồ ›</Text>
      </Pressable>
      {group.buses.map((bus, index) => {
        const soon = Number(bus.TimeRemained) < 180;
        return (
          <Pressable
            key={`${bus.BienKiemSoat}-${index}`}
            onPress={() => onMap?.(group.fleet, bus.BienKiemSoat)}
            style={({ pressed }) => [styles.busRow, soon && styles.busSoon, pressed && styles.pressed]}
          >
            <Text style={styles.plate}>{formatPlate(bus.BienKiemSoat)}</Text>
            <Text style={styles.eta}>
              {[formatSeconds(bus.TimeRemained), formatMeters(bus.PartRemained)].filter(Boolean).join(" · ")}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---- Tìm điểm ----
function Search({ ready, error, onPick }) {
  const [query, setQuery] = useState("");
  const [near, setNear] = useState(null);
  const [locating, setLocating] = useState(false);
  const [locError, setLocError] = useState("");

  const results = useMemo(() => (ready && query.trim().length >= 2 ? searchStops(query) : []), [ready, query]);

  const findNear = async () => {
    setLocError("");
    setLocating(true);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== "granted") {
        setLocError("Chưa được phép dùng vị trí.");
        return;
      }
      const position =
        (await Location.getLastKnownPositionAsync({ maxAge: 60000 })) ||
        (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
      const list = stopsNear(position.coords.latitude, position.coords.longitude);
      setNear(list);
      if (!list.length) setLocError("Không có điểm dừng nào trong 600 m.");
    } catch (e) {
      setLocError(e.message || "Không lấy được vị trí.");
    } finally {
      setLocating(false);
    }
  };

  if (!ready) {
    return (
      <View style={styles.empty}>
        {error ? (
          <Text style={styles.emptyText}>{error}</Text>
        ) : (
          <>
            <ActivityIndicator color={colors.ink} />
            <Text style={styles.emptyText}>Đang tải danh sách điểm dừng (lần đầu có thể mất khoảng 1 phút)…</Text>
          </>
        )}
      </View>
    );
  }

  const list = query.trim().length >= 2 ? results : near || [];
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.searchBar}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Tên điểm, phố… (vd: Bà Triệu)"
          style={styles.input}
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
        <Pressable style={styles.secondary} onPress={findNear} disabled={locating}>
          <Text style={styles.secondaryText}>{locating ? "Đang tìm…" : "Gần tôi"}</Text>
        </Pressable>
      </View>
      {locError ? <Text style={styles.note}>{locError}</Text> : null}
      {query.trim().length >= 2 && !results.length ? <Text style={styles.note}>Không tìm thấy điểm nào.</Text> : null}
      <FlatList
        data={list}
        keyExtractor={(item, i) => `${item.id || item.name}-${i}`}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => <StopRow stop={item} onPress={() => onPick(item)} />}
      />
    </View>
  );
}

function StopRow({ stop, onPress, right }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.stopRow, pressed && { opacity: 0.6 }]}>
      <View style={{ flex: 1 }}>
        <Text style={styles.stopRowName}>{stop.name}</Text>
        <Text style={styles.muted} numberOfLines={1}>
          {[stop.meters != null ? `${stop.meters} m` : "", stop.address, sortRoutes(stop.routes || []).join(", ")]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      {right}
    </Pressable>
  );
}

// ---- Yêu thích ----
function Favorites({ list, current, onPick, onRemove }) {
  if (!list.length) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>Chưa lưu điểm nào. Bấm ☆ ở màn Xe sắp tới để lưu.</Text>
      </View>
    );
  }
  return (
    <FlatList
      data={list}
      keyExtractor={(item, i) => `${item.id || item.name}-${i}`}
      renderItem={({ item }) => (
        <StopRow
          stop={item}
          onPress={() => onPick(item)}
          right={
            <Pressable onPress={() => onRemove(item)} style={styles.remove} accessibilityLabel="Bỏ lưu">
              <Text style={styles.removeText}>{sameStop(item, current) ? "★" : "✕"}</Text>
            </Pressable>
          }
        />
      )}
    />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  header: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 6 },
  headerRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  netButton: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  netButtonActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  netButtonText: { fontSize: 12, fontWeight: "700", color: colors.ink },
  kicker: { fontSize: 11, letterSpacing: 1, color: "#b7791f", fontWeight: "700" },
  title: { fontSize: 20, fontWeight: "800", color: colors.ink },
  body: { flex: 1 },
  tabs: { flexDirection: "row", gap: 6, padding: 8, borderTopWidth: 1, borderColor: colors.line, backgroundColor: colors.paper },
  tab: { flex: 1, paddingVertical: 10, borderRadius: 12, alignItems: "center", backgroundColor: colors.card, borderWidth: 1, borderColor: colors.line },
  tabActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  tabText: { fontSize: 12, fontWeight: "600", color: colors.ink },
  mapLink: { fontSize: 12, fontWeight: "700", color: "#1d4ed8" },
  pressed: { opacity: 0.6 },
  tabTextActive: { color: "#fff" },
  scroll: { padding: 12, paddingBottom: 24, gap: 10 },
  card: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, padding: 14 },
  stopHead: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  stopName: { fontSize: 18, fontWeight: "800", color: colors.ink, marginVertical: 2 },
  muted: { fontSize: 13, color: colors.muted },
  iconButton: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  iconButtonOn: { backgroundColor: colors.yellowSoft, borderColor: colors.yellow },
  iconText: { fontSize: 22, color: colors.ink },
  chips: { marginTop: 10, flexGrow: 0 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: colors.line, marginRight: 6, backgroundColor: colors.card },
  chipActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 13, fontWeight: "700", color: colors.ink },
  chipTextActive: { color: "#fff" },
  status: { marginTop: 10, fontSize: 12, color: colors.muted },
  note: { padding: 14, color: colors.muted, fontSize: 14 },
  fleet: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, overflow: "hidden" },
  fleetHead: { flexDirection: "row", gap: 12, alignItems: "center", padding: 12 },
  badge: { minWidth: 56, paddingHorizontal: 8, height: 44, borderRadius: 12, backgroundColor: colors.yellow, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 17, fontWeight: "800", color: colors.ink },
  fleetName: { fontSize: 15, fontWeight: "700", color: colors.ink },
  busRow: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: 1, borderColor: colors.line },
  busSoon: { backgroundColor: colors.amberSoft },
  plate: { fontSize: 14, color: colors.muted, fontVariant: ["tabular-nums"] },
  eta: { fontSize: 14, fontWeight: "700", color: colors.ink },
  depot: { gap: 10, opacity: 0.85 },
  depotTitle: { fontSize: 13, fontWeight: "700", color: colors.muted, marginTop: 6 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 14 },
  emptyText: { fontSize: 15, color: colors.muted, textAlign: "center" },
  primary: { backgroundColor: colors.ink, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12 },
  primaryText: { color: "#fff", fontWeight: "700" },
  searchBar: { flexDirection: "row", gap: 8, padding: 12 },
  input: { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.line, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  secondary: { paddingHorizontal: 14, justifyContent: "center", borderRadius: 12, backgroundColor: colors.yellow },
  secondaryText: { fontWeight: "700", color: colors.ink },
  stopRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  stopRowName: { fontSize: 15, fontWeight: "700", color: colors.ink },
  remove: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  removeText: { fontSize: 18, color: colors.muted },
});
