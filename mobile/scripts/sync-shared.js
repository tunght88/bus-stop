// Chép phần code dùng chung của web/server vào app (Metro chỉ đóng gói file trong thư mục app).
// Chạy tự động trước `npm start` / `npm run android` / build; sửa code ở ../lib và ../public, không sửa bản chép.
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..", "..");
const out = path.resolve(__dirname, "..", "shared");
const files = [
  ["lib/live.js", "lib/live.js"],
  ["public/places.js", "public/places.js"],
];

for (const [from, to] of files) {
  const target = path.join(out, to);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const banner = `// BẢN CHÉP từ ${from} — đừng sửa ở đây, sửa bản gốc rồi chạy \`npm run sync\`.\n`;
  fs.writeFileSync(target, banner + fs.readFileSync(path.join(root, from), "utf8"));
}
console.log(`Đã chép ${files.length} file dùng chung vào shared/`);
