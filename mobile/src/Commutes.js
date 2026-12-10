// "Chuyến quen": cặp điểm dừng + tuyến hay đi. Màn đầu hiện ngay còn mấy phút xe tới.
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { fetchArrivals } from "./arrivals";
import { arriveAt, formatSeconds } from "./format";
import { colors } from "./theme";
import Icon from "./Icon";

const REFRESH_MS = 30000;
export const COMMUTE_MAX = 6;

export const commuteKey = (item) => `${item.stop.id || `${item.stop.lat},${item.stop.lng}`}|${item.route}`;

function stopKey(stop) {
  return stop.id || `${stop.lat},${stop.lng}`;
}

export default function Commutes({ list, onOpen, onRemove }) {
  const [times, setTimes] = useState({}); // commuteKey → { seconds, plate } | { none: true } | { error: true }
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (!list.length || busy.current) return;
    busy.current = true;
    try {
      // Mỗi điểm hỏi một lần, kèm mọi tuyến quen của điểm đó.
      const byStop = new Map();
      for (const item of list) {
        const key = stopKey(item.stop);
        if (!byStop.has(key)) byStop.set(key, { stop: item.stop, routes: new Set() });
        byStop.get(key).routes.add(item.route);
      }
      const next = {};
      await Promise.all(
        [...byStop.values()].map(async ({ stop, routes }) => {
          let data = null;
          try {
            data = await fetchArrivals(stop, [...routes]);
          } catch {}
          for (const route of routes) {
            const key = commuteKey({ stop, route });
            if (!data) {
              next[key] = { error: true };
              continue;
            }
            const buses = (data.dt || [])
              .filter((bus) => String(bus.Fleet || "").toUpperCase() === route)
              .sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
            next[key] = buses.length
              ? { seconds: Number(buses[0].TimeRemained), then: buses[1] ? Number(buses[1].TimeRemained) : null }
              : { none: true };
          }
        })
      );
      setTimes(next);
    } finally {
      busy.current = false;
    }
  }, [list]);

  useEffect(() => {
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
  }, [load]);

  if (!list.length) return null;
  return (
    <View style={styles.box}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="clock" size={15} color={colors.muted} />
        <Text style={styles.title}>Chuyến quen</Text>
      </View>
      {list.map((item) => {
        const key = commuteKey(item);
        const time = times[key];
        let main = "…";
        let sub = "";
        if (time?.error) main = "Lỗi mạng";
        else if (time?.none) main = "Chưa có xe";
        else if (time) {
          main = formatSeconds(time.seconds);
          sub = [arriveAt(time.seconds), time.then != null ? `chuyến sau ${formatSeconds(time.then)}` : ""]
            .filter(Boolean)
            .join(" · ");
        }
        return (
          <Pressable
            key={key}
            onPress={() => onOpen(item)}
            onLongPress={() => onRemove(item)}
            style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}
            accessibilityHint="Bấm giữ để bỏ chuyến quen"
          >
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{item.route}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.name} numberOfLines={1}>
                {item.stop.name}
              </Text>
              {sub ? <Text style={styles.sub}>{sub}</Text> : null}
            </View>
            <Text style={[styles.eta, time?.seconds != null && time.seconds < 180 && styles.soon]}>{main}</Text>
          </Pressable>
        );
      })}
      <Text style={styles.hint}>Bấm để xem chi tiết · bấm giữ để bỏ</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, padding: 12, gap: 8 },
  title: { fontSize: 13, fontWeight: "800", color: colors.muted },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  badge: { minWidth: 48, paddingHorizontal: 6, height: 36, borderRadius: 10, backgroundColor: colors.yellow, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 15, fontWeight: "800", color: colors.ink },
  name: { fontSize: 14, fontWeight: "700", color: colors.ink },
  sub: { fontSize: 12, color: colors.muted },
  eta: { fontSize: 16, fontWeight: "800", color: colors.ink },
  soon: { color: colors.red },
  hint: { fontSize: 11, color: colors.muted },
});
