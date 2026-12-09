// Vị trí người dùng khi app đang mở (để tìm điểm gần nhất và tính thời gian đi bộ).
// Chỉ theo dõi khi app ở trước mặt; ra nền thì dừng cho đỡ pin.
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import * as Location from "expo-location";

export default function useUserLocation() {
  const [pos, setPos] = useState(null); // { lat, lng, at }
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    let sub = null;
    let alive = true;
    const apply = (loc) => {
      if (alive && loc?.coords) setPos({ lat: loc.coords.latitude, lng: loc.coords.longitude, at: Date.now() });
    };
    const start = async () => {
      if (sub) return;
      try {
        let perm = await Location.getForegroundPermissionsAsync();
        if (perm.status !== "granted" && perm.canAskAgain) perm = await Location.requestForegroundPermissionsAsync();
        if (perm.status !== "granted") {
          if (alive) setDenied(true);
          return;
        }
        if (alive) setDenied(false);
        apply(await Location.getLastKnownPositionAsync({ maxAge: 5 * 60 * 1000 }).catch(() => null));
        if (!alive || sub) return;
        sub = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.Balanced, distanceInterval: 20, timeInterval: 15000 },
          apply
        );
        if (!alive) stop();
      } catch {}
    };
    const stop = () => {
      sub?.remove();
      sub = null;
    };
    start();
    const appSub = AppState.addEventListener("change", (state) => {
      if (state === "active") start();
      else stop();
    });
    return () => {
      alive = false;
      stop();
      appSub.remove();
    };
  }, []);

  return { pos, denied };
}
