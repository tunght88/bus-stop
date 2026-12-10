// Dải các cảnh báo đang bật (xe sắp tới / sắp tới điểm xuống), có nút hủy.
import { useEffect, useState } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { checkAlerts, describeAlert, loadAlerts, onAlerts, removeAlert, resumeAlerts } from "./alerts";
import { colors } from "./theme";
import Icon from "./Icon";

const FOREGROUND_CHECK_MS = 15000;

export default function AlertsBar() {
  const [list, setList] = useState([]);

  useEffect(() => {
    let alive = true;
    resumeAlerts().then((items) => alive && setList(items)).catch(() => {});
    const off = onAlerts((items) => alive && setList(items));
    // Dự phòng khi app đang mở: tự kiểm tra cảnh báo xe (dịch vụ nền cũng làm việc này).
    const timer = setInterval(() => {
      if (AppState.currentState === "active") checkAlerts(null).catch(() => {});
    }, FOREGROUND_CHECK_MS);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") loadAlerts().then((items) => alive && setList(items));
    });
    return () => {
      alive = false;
      off();
      clearInterval(timer);
      sub.remove();
    };
  }, []);

  if (!list.length) return null;
  return (
    <View style={styles.bar}>
      {list.map((alert) => (
        <View key={alert.id} style={styles.row}>
          <Icon name="bell" size={16} color={colors.ink} filled />
          <Text style={styles.text} numberOfLines={2}>
            {describeAlert(alert)}
          </Text>
          <Pressable onPress={() => removeAlert(alert.id)} hitSlop={8} style={styles.cancel} accessibilityLabel="Hủy cảnh báo">
            <Text style={styles.cancelText}>Hủy</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { marginHorizontal: 12, marginBottom: 6, padding: 8, borderRadius: 12, backgroundColor: colors.yellowSoft, borderWidth: 1, borderColor: colors.yellow, gap: 6 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  bell: { fontSize: 14 },
  text: { flex: 1, fontSize: 13, fontWeight: "600", color: colors.ink },
  cancel: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, borderWidth: 1, borderColor: colors.ink },
  cancelText: { fontSize: 12, fontWeight: "700", color: colors.ink },
});
