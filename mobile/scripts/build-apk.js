// Build APK release trên máy (không cần EAS):
//   1. dùng Java 17 + Android SDK trong D:\dev-tools (đổi bằng biến DEV_TOOLS)
//   2. tạo khóa ký keystore/release.jks nếu chưa có (mật khẩu trong keystore/release.properties)
//   3. expo prebuild -p android, gắn cấu hình ký, gradlew assembleRelease
//   4. chép APK ra dist/hanoi-bus-race-<version>.apk (máy ảo: --emulator → ...-emulator.apk)
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Windows: đường dẫn file C++ của React Native vượt 260 ký tự, cần bật đường dẫn dài
// (HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled = 1, cần quyền quản trị)
// và CMake >= 3.31 (ninja kèm theo hiểu đường dẫn dài).
const CMAKE_VERSION = "3.31.6";
if (process.platform === "win32") {
  let longPaths = false;
  try {
    longPaths = /LongPathsEnabled\s+REG_DWORD\s+0x1\b/.test(
      execFileSync("reg", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"], {
        encoding: "utf8",
      })
    );
  } catch {}
  if (!longPaths) {
    console.error(
      "Chưa bật đường dẫn dài của Windows. Mở PowerShell bằng quyền quản trị và chạy:\n" +
        '  New-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem" -Name LongPathsEnabled -Value 1 -PropertyType DWORD -Force'
    );
    process.exit(1);
  }
}

const app = path.resolve(__dirname, "..");
const emulator = process.argv.includes("--emulator");
const tools = process.env.DEV_TOOLS || "D:\\dev-tools";
const env = {
  ...process.env,
  JAVA_HOME: path.join(tools, "jdk17"),
  ANDROID_HOME: path.join(tools, "android-sdk"),
  ANDROID_SDK_ROOT: path.join(tools, "android-sdk"),
  NODE_ENV: "production",
  CI: "1", // không hỏi xác nhận khi prebuild --clean
};
env.Path = [path.join(tools, "node22"), path.join(env.JAVA_HOME, "bin"), env.Path || env.PATH].join(path.delimiter);
env.PATH = env.Path;

// Java/Gradle không tự dùng proxy của Windows: đọc proxy từ registry và truyền cho JVM.
// jdk.net.unixdomain.tmpdir: tránh lỗi "Unable to establish loopback connection" của Java trên máy này.
function windowsProxyOptions() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { encoding: "utf8" }
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/.test(out)) return [];
    const server = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(out)?.[1];
    if (!server) return [];
    const entry = server.split(";").find((part) => /^https?=/.test(part)) || server;
    const [host, port] = entry.replace(/^https?=/, "").replace(/^https?:\/\//, "").split(":");
    const bypass = (/ProxyOverride\s+REG_SZ\s+(\S+)/.exec(out)?.[1] || "")
      .split(";")
      .filter(Boolean)
      .map((item) => (item === "<local>" ? "localhost|127.0.0.1" : item))
      .join("|");
    const opts = [];
    for (const scheme of ["http", "https"]) {
      opts.push(`-D${scheme}.proxyHost=${host}`, `-D${scheme}.proxyPort=${port || 80}`);
    }
    if (bypass) opts.push(`"-Dhttp.nonProxyHosts=${bypass}"`);
    return opts;
  } catch {
    return [];
  }
}
const tmp = path.join(tools, "tmp");
fs.mkdirSync(tmp, { recursive: true });
env.JAVA_TOOL_OPTIONS = [`-Djdk.net.unixdomain.tmpdir=${tmp}`, ...windowsProxyOptions()].join(" ");

const run = (cmd, args, cwd = app) => execFileSync(cmd, args, { cwd, env, stdio: "inherit", shell: true });

// ---- Khóa ký ----
const keyDir = path.join(app, "keystore");
const keyFile = path.join(keyDir, "release.jks");
const propsFile = path.join(keyDir, "release.properties");
if (!fs.existsSync(keyFile)) {
  fs.mkdirSync(keyDir, { recursive: true });
  const password = crypto.randomBytes(18).toString("base64url");
  run(path.join(env.JAVA_HOME, "bin", "keytool"), [
    "-genkeypair", "-v", "-storetype", "PKCS12", "-keystore", `"${keyFile}"`,
    "-alias", "bus", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
    "-storepass", password, "-keypass", password, "-dname", '"CN=Bus Ha Noi"',
  ]);
  fs.writeFileSync(propsFile, `storePassword=${password}\nkeyPassword=${password}\nkeyAlias=bus\n`);
  console.log("Đã tạo khóa ký mới ở keystore/ — GIỮ LẠI file này, mất là không cập nhật được app đã cài.");
}
const props = Object.fromEntries(
  fs.readFileSync(propsFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => line.split("=", 2))
);

// ---- Prebuild + ký ----
// Tạo lại android/ mỗi lần: bộ đệm CMake ghi đường dẫn tuyệt đối, đổi ổ là hỏng.
run("npx", ["expo", "prebuild", "-p", "android", "--no-install", "--clean"]);
const propsPath = path.join(app, "android", "gradle.properties");
let gradleProps = fs.readFileSync(propsPath, "utf8");
// Mặc định chỉ build cho chip ARM của điện thoại thật: nhanh hơn, APK nhỏ hơn.
// `npm run build:apk -- --emulator`: chỉ x86_64 cho máy ảo Android trên PC.
const archs = emulator ? "x86_64" : "arm64-v8a,armeabi-v7a";
gradleProps = /^reactNativeArchitectures=.*$/m.test(gradleProps)
  ? gradleProps.replace(/^reactNativeArchitectures=.*$/m, `reactNativeArchitectures=${archs}`)
  : `${gradleProps}\nreactNativeArchitectures=${archs}\n`;
fs.writeFileSync(propsPath, gradleProps);
const gradleFile = path.join(app, "android", "app", "build.gradle");
let gradle = fs.readFileSync(gradleFile, "utf8");
if (!gradle.includes("busRelease")) {
  const store = keyFile.replace(/\\/g, "/");
  gradle = gradle.replace(
    /signingConfigs\s*\{/,
    `signingConfigs {
        busRelease {
            storeFile file('${store}')
            storePassword '${props.storePassword}'
            keyAlias '${props.keyAlias}'
            keyPassword '${props.keyPassword}'
        }`
  );
  // Bản release ký bằng khóa riêng thay vì khóa debug.
  gradle = gradle.replace(
    /(release\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
    "$1signingConfig signingConfigs.busRelease"
  );
  if (!gradle.includes("signingConfigs.busRelease")) throw new Error("Không gắn được cấu hình ký vào build.gradle.");
  // CMake mới (ninja hiểu đường dẫn dài trên Windows).
  gradle = gradle.replace(/android\s*\{/, `android {\n    externalNativeBuild { cmake { version "${CMAKE_VERSION}" } }`);
  fs.writeFileSync(gradleFile, gradle);
}
fs.writeFileSync(
  path.join(app, "android", "local.properties"),
  `sdk.dir=${env.ANDROID_HOME.replace(/\\/g, "\\\\").replace(/:/g, "\\:")}\n`
);

const androidDir = path.join(app, "android");
const gradlew = path.join(androidDir, process.platform === "win32" ? "gradlew.bat" : "gradlew");
run(`"${gradlew}"`, ["assembleRelease", "--console=plain"], androidDir);

const version = JSON.parse(fs.readFileSync(path.join(app, "app.json"), "utf8")).expo.version;
const built = path.join(app, "android", "app", "build", "outputs", "apk", "release", "app-release.apk");
const outDir = path.join(app, "dist");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `hanoi-bus-race-${version}${emulator ? "-emulator" : ""}.apk`);
fs.copyFileSync(built, out);
console.log(`APK: ${out} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
