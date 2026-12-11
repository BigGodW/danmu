"use strict";

/**
 * 用「打包产物内的代码」跑一次真实的快手登录流程，定位 exe 版失败在哪一步。
 *
 * 用法：
 *   node tools/probe-ks-login.js            # 跑源码版代码
 *   npx electron tools/probe-ks-login.js    # 跑 Electron 宿主
 *
 * 可通过环境变量切换代码来源：
 *   PROBE_CODE=asar node tools/probe-ks-login.js   # 跑 dist/win-unpacked 的 asar 内代码
 */

const path = require("path");
const fs = require("fs");

// 决定代码来源：asar 内 or 源码
let baseDir = path.resolve(__dirname, "..");
if (process.env.PROBE_CODE === "asar") {
  const asarRoot = process.env.ASAR_ROOT || path.join(baseDir, "dist", "win-unpacked", "resources", "app");
  if (!fs.existsSync(asarRoot)) {
    console.error("找不到 asar 解包目录：", asarRoot);
    process.exit(1);
  }
  baseDir = asarRoot;
}

const { KuaishouBrowserLogin } = require(path.join(baseDir, "src", "platforms", "kuaishou-login.js"));

const room = process.env.KS_ROOM || "";
const userDataDir = process.env.KS_PROFILE || path.resolve(baseDir, ".ks_profile");

async function main() {
  console.log("=== 代码来源:", process.env.PROBE_CODE === "asar" ? "打包产物 asar 内" : "源码");
  console.log("baseDir :", baseDir);
  console.log("profile :", userDataDir);
  console.log("room    :", room || "(未指定)");

  const login = new KuaishouBrowserLogin({
    room,
    userDataDir,
    headless: false,
    timeout: 90,
    onStatus: (msg) => console.log("[status]", msg),
  });

  const t0 = Date.now();
  try {
    const creds = await login.waitForLogin();
    console.log("=== 成功，用时", Date.now() - t0, "ms ===");
    console.log("cookie 长度:", String(creds.cookie || "").length);
    console.log("kww 长度   :", String(creds.kww || "").length);
    console.log("UA         :", String(creds.user_agent || "").slice(0, 70));
    const names = String(creds.cookie || "")
      .split(";")
      .map((s) => s.trim().split("=")[0])
      .filter(Boolean);
    console.log("cookie 名  :", names.join(", "));
  } catch (err) {
    console.log("=== 失败，用时", Date.now() - t0, "ms ===");
    console.log("错误:", err && err.message);
  } finally {
    await login.close().catch(() => {});
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
