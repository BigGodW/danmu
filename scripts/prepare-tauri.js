"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const tauriDir = path.join(root, "src-tauri");
const appDir = path.join(tauriDir, "resources", "app");
const binDir = path.join(tauriDir, "binaries");

fs.rmSync(appDir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(appDir), { recursive: true });
fs.mkdirSync(binDir, { recursive: true });

function copy(rel) {
  const src = path.join(root, rel);
  const dst = path.join(appDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.statSync(src).isDirectory()) fs.cpSync(src, dst, { recursive: true });
  else fs.copyFileSync(src, dst);
}

for (const rel of [
  "package.json",
  "src",
  "public",
  "web/dist",
  "node_modules/playwright-core",
  "node_modules/protobufjs",
  "node_modules/ws",
  "node_modules/@protobufjs",
  "node_modules/long",
]) {
  copy(rel);
}

// 原型包只依赖 playwright-core，避免把 playwright 测试运行器一起打包。
for (const rel of ["src/platforms/browser.js", "src/platforms/wechat.js"]) {
  const file = path.join(appDir, rel);
  const source = fs.readFileSync(file, "utf8");
  fs.writeFileSync(
    file,
    source.replace(/require\(['"]playwright['"]\)/g, 'require("playwright-core")'),
  );
}

// trace viewer / recorder 资源与 Windows 依赖诊断工具，抓取流程不需要。
fs.rmSync(path.join(appDir, "node_modules/playwright-core/lib/vite"), {
  recursive: true,
  force: true,
});
fs.rmSync(path.join(appDir, "node_modules/playwright-core/bin/PrintDeps.exe"), {
  force: true,
});

const entry = `"use strict";

const path = require("path");
const { startApp } = require("./src/app");

async function main() {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";
  const dataDir = process.env.DATA_DIR || path.join(__dirname, "data");
  const app = await startApp({ dataDir, port, host, quiet: true });
  const shownPort = (app.address && app.address.port) || port;
  console.log("DANMU_READY " + shownPort);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("启动失败：", err);
  process.exit(1);
});
`;
fs.writeFileSync(path.join(appDir, "tauri-entry.js"), entry);

const suffix = process.env.TAURI_TARGET_TRIPLE || "x86_64-pc-windows-gnu";
fs.copyFileSync(process.execPath, path.join(binDir, `danmaku-node-${suffix}.exe`));

console.log(`Tauri 资源已准备：${appDir}`);
