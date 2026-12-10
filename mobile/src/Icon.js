// Biểu tượng nét (giống bộ icon của web, public/index.html), vẽ bằng react-native-svg.
// <Icon name="clock" size={20} color="#17211c" filled />
import Svg, { Circle, Path, Rect } from "react-native-svg";

const SHAPES = {
  // Cùng hình với web.
  clock: [["c", 12, 12, 9], ["p", "M12 7v5l3 2"]],
  map: [["p", "M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z"], ["p", "M9 4v14M15 6v14"]],
  search: [["c", 11, 11, 7], ["p", "m20 20-4-4"]],
  star: [["p", "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z", true]],
  route: [["c", 6, 19, 2], ["c", 18, 5, 2], ["p", "M8 19h7.5a3.5 3.5 0 0 0 0-7h-7a3.5 3.5 0 0 1 0-7H16"]],
  refresh: [["p", "M20 12a8 8 0 1 1-2.34-5.66"], ["p", "M20 4v5h-5"]],
  arrow: [["p", "M5 12h14M13 6l6 6-6 6"]],
  close: [["p", "M6 6l12 12M18 6 6 18"]],
  bus: [["r", 4, 3, 16, 14, 2], ["p", "M4 11h16M7 17v3M17 17v3M8 14h.01M16 14h.01"]],
  // Thêm cho app.
  bell: [["p", "M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z", true], ["p", "M10 20a2 2 0 0 0 4 0"]],
  pin: [["p", "M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z", true], ["c", 12, 10, 2.5]],
  locate: [["c", 12, 12, 7], ["c", 12, 12, 2], ["p", "M12 2v3M12 19v3M2 12h3M19 12h3"]],
  swap: [["p", "M7 20V4M3 8l4-4 4 4M17 4v16M13 16l4 4 4-4"]],
  plus: [["p", "M12 5v14M5 12h14"]],
  trash: [["p", "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"]],
  back: [["p", "M15 6l-6 6 6 6"]],
  next: [["p", "m9 6 6 6-6 6"]],
  share: [["p", "M4 13v6a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6M12 3v12M7 8l5-5 5 5"]],
  signal: [["p", "M4 20v-3M9 20v-7M14 20V9M19 20V5"]],
  train: [["r", 5, 3, 14, 13, 3], ["p", "M5 10h14M9 13h.01M15 13h.01M8 19l-2 2M16 19l2 2"]],
  walk: [["c", 13, 4, 1.8], ["p", "M10 21l2-6 3 2v4M12 15l-1-5 4 2 3 1M11 10l-3 2-1 4"]],
};

export default function Icon({ name, size = 20, color = "#17211c", filled = false, strokeWidth = 2, style }) {
  const shape = SHAPES[name];
  if (!shape) return null;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" style={style} accessible={false}>
      {shape.map((part, i) => {
        const common = {
          stroke: color,
          strokeWidth,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          fill: filled && part[part.length - 1] === true ? color : "none",
        };
        if (part[0] === "c") return <Circle key={i} {...common} cx={part[1]} cy={part[2]} r={part[3]} />;
        if (part[0] === "r") return <Rect key={i} {...common} x={part[1]} y={part[2]} width={part[3]} height={part[4]} rx={part[5]} />;
        return <Path key={i} {...common} d={part[1]} />;
      })}
    </Svg>
  );
}
