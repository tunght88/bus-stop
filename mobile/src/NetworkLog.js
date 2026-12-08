// Màn Nhật ký mạng: danh sách request (mới nhất trên cùng) với trạng thái, thời gian, dung lượng.
// Bấm một dòng để xem đầy đủ địa chỉ / lỗi.
import { useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { clearEntries, getEntries, onEntries } from "./netlog";
import { colors } from "./theme";

const SLOW_MS = 1000;
const VERY_SLOW_MS = 3000;

const FILTERS = [
  { key: "all", label: "Tất cả" },
  { key: "slow", label: "Chậm >1s" },
  { key: "error", label: "Lỗi" },
  { key: "http", label: "HTTP" },
  { key: "ws", label: "Socket" },
];

function timeOf(entry) {
  return entry.total ?? entry.ms;
}

function isError(entry) {
  return Boolean(entry.error) || (entry.kind === "http" && !entry.pending && (entry.status === 0 || entry.status >= 400));
}

function shortUrl(url) {
  const text = String(url || "");
  const match = text.match(/^\w+:\/\/([^/]+)(\/[^?]*)?(\?.*)?$/);
  if (!match) return text;
  const host = match[1].replace(/^www\./, "").replace("bus-stop-idr3.onrender.com", "server");
  return `${host}${match[2] || ""}${match[3] ? match[3].slice(0, 60) : ""}`;
}

function formatMs(ms) {
  if (ms == null) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

function formatSize(size) {
  if (!size) return "";
  return size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`;
}

function clockAt(at) {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

export default function NetworkLog() {
  const [list, setList] = useState(getEntries);
  const [filter, setFilter] = useState("all");
  const [open, setOpen] = useState(null);
  const [, setTick] = useState(0);

  useEffect(() => onEntries(setList), []);
  // Request còn chờ: cập nhật số giây đang chờ.
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  const shown = useMemo(
    () =>
      list.filter((entry) => {
        if (filter === "slow") return (timeOf(entry) ?? (entry.pending ? Date.now() - entry.start : 0)) > SLOW_MS;
        if (filter === "error") return isError(entry);
        if (filter === "http" || filter === "ws") return entry.kind === filter;
        return true;
      }),
    [list, filter]
  );

  const http = list.filter((entry) => entry.kind === "http" && !entry.pending && timeOf(entry) != null);
  const slow = http.filter((entry) => timeOf(entry) > SLOW_MS).length;
  const avg = http.length ? Math.round(http.reduce((sum, entry) => sum + timeOf(entry), 0) / http.length) : 0;

  return (
    <View style={styles.wrap}>
      <View style={styles.bar}>
        <Text style={styles.summary}>
          {list.length} dòng · {http.length} HTTP · TB {formatMs(avg) || "—"} · {slow} chậm
        </Text>
        <Pressable onPress={clearEntries} style={styles.clear}>
          <Text style={styles.clearText}>Xóa</Text>
        </Pressable>
      </View>
      <View style={styles.filters}>
        {FILTERS.map((item) => (
          <Pressable
            key={item.key}
            onPress={() => setFilter(item.key)}
            style={[styles.chip, filter === item.key && styles.chipActive]}
          >
            <Text style={[styles.chipText, filter === item.key && styles.chipTextActive]}>{item.label}</Text>
          </Pressable>
        ))}
      </View>
      <FlatList
        data={shown}
        keyExtractor={(entry) => String(entry.id)}
        ListEmptyComponent={<Text style={styles.empty}>Chưa có request nào. Dùng app rồi quay lại đây.</Text>}
        renderItem={({ item }) => <Row entry={item} open={open === item.id} onPress={() => setOpen(open === item.id ? null : item.id)} />}
      />
    </View>
  );
}

function Row({ entry, open, onPress }) {
  const time = timeOf(entry);
  const waiting = entry.pending ? Date.now() - entry.start : null;
  const shownMs = time ?? waiting;
  const speed = shownMs > VERY_SLOW_MS ? styles.verySlow : shownMs > SLOW_MS ? styles.slow : null;
  const error = isError(entry);
  const status = entry.pending ? "…" : entry.kind === "ws" ? (entry.error ? "✕" : "WS") : entry.status || "✕";
  const title = entry.kind === "ws" ? entry.text : shortUrl(entry.url);
  return (
    <Pressable onPress={onPress} style={styles.row}>
      <View style={styles.rowTop}>
        <Text style={[styles.status, error && styles.error]}>{status}</Text>
        <Text style={styles.method}>{entry.method}</Text>
        <Text style={[styles.url, error && styles.error]} numberOfLines={open ? undefined : 1}>
          {title}
        </Text>
      </View>
      <View style={styles.rowBottom}>
        <Text style={styles.meta}>{clockAt(entry.start)}</Text>
        <Text style={[styles.meta, styles.time, speed]}>
          {entry.pending ? `đang chờ ${formatMs(waiting)}` : formatMs(shownMs)}
          {entry.total != null && entry.ms != null && entry.total - entry.ms > 200 ? ` (header ${formatMs(entry.ms)})` : ""}
        </Text>
        <Text style={styles.meta}>{formatSize(entry.size)}</Text>
      </View>
      {open ? (
        <View style={styles.detail}>
          {entry.url ? <Text style={styles.detailText} selectable>{entry.url}</Text> : null}
          {entry.error ? <Text style={[styles.detailText, styles.error]}>{entry.error}</Text> : null}
        </View>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  bar: { flexDirection: "row", alignItems: "center", paddingHorizontal: 12, gap: 8 },
  summary: { flex: 1, fontSize: 12, color: colors.muted },
  clear: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  clearText: { fontSize: 13, fontWeight: "700", color: colors.ink },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 12, paddingVertical: 8 },
  chip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  chipActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 12, fontWeight: "700", color: colors.ink },
  chipTextActive: { color: "#fff" },
  empty: { padding: 24, textAlign: "center", color: colors.muted },
  row: { paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  rowTop: { flexDirection: "row", alignItems: "center", gap: 6 },
  status: { width: 30, fontSize: 12, fontWeight: "800", color: "#1f7a4d" },
  method: { width: 38, fontSize: 11, fontWeight: "700", color: colors.muted },
  url: { flex: 1, fontSize: 12, color: colors.ink },
  rowBottom: { flexDirection: "row", gap: 10, marginTop: 2, paddingLeft: 36 },
  meta: { fontSize: 11, color: colors.muted },
  time: { fontWeight: "700" },
  slow: { color: "#b45309" },
  verySlow: { color: "#d64545" },
  error: { color: "#d64545" },
  detail: { marginTop: 6, paddingLeft: 36, gap: 4 },
  detailText: { fontSize: 11, color: colors.ink },
});
