// Bộ nhớ đệm bằng file trong thư mục tài liệu của app (AsyncStorage không chứa nổi dữ liệu lớn).
import { File, Paths } from "expo-file-system";

function fileFor(name) {
  return new File(Paths.document, `cache-${String(name).replace(/[^a-z0-9_-]/gi, "_")}.json`);
}

export function readCache(name) {
  try {
    const file = fileFor(name);
    if (!file.exists) return null;
    return JSON.parse(file.textSync());
  } catch {
    return null;
  }
}

export async function writeCache(name, value) {
  try {
    const file = fileFor(name);
    if (!file.exists) file.create();
    await file.write(JSON.stringify(value));
  } catch {
    // Không lưu được thì lần sau tải lại.
  }
}

// Giá trị lưu kèm thời điểm; quá maxAge thì coi như cũ (vẫn trả về để dùng tạm).
export function readFresh(name, maxAge) {
  const hit = readCache(name);
  if (!hit || typeof hit.at !== "number") return { value: null, fresh: false };
  return { value: hit.value, fresh: Date.now() - hit.at < maxAge };
}

export function writeFresh(name, value) {
  return writeCache(name, { at: Date.now(), value });
}
