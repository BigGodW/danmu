"use strict";

/**
 * 决定性探针：Electron 宿主 + launchPersistentContext + 真实快手页面。
 *
 * 覆盖前面探针未测的组合：
 *   - launchPersistentContext（项目实际用的是这个，不是 launch + newContext）
 *   - 真实快手页面（kww 依赖页面里的 window.kwpsec）
 *   - 真实的 .ks_profile
 *
 * 用法：npx electron tools/probe-electron-ks.js
 */

const path = require("path");
const { app } = require("electron");

const room = process.env.KS_ROOM || "";
const profile = process.env.KS_PROFILE || path.resolve(__dirname, "..", ".ks_profile");

async function main() {
  console.log("=== Electron 宿主 ===");
  console.log("execPath:", process.execPath);
  console.log("electron:", process.versions.electron || "(无)");
  console.log("profile :", profile);
  console.log("room    :", room || "(未指定)");

  const { KuaishouBrowserLogin } = require(path.resolve(__dirname, "..", "src", "platforms", "kuaishou-login.js"));
  const login = new KuaishouBrowserLogin({
    room,
    userDataDir: profile,
    headless: false,
    timeout: 120,
    onStatus: (msg) => console.log("[status]", msg),
  });

  const t0 = Date.now();
  try {
    const creds = await login.waitForLogin();
    console.log("=== 成功，用时", Date.now() - t0, "ms ===");
    console.log("cookie 长度:", String(creds.cookie || "").length);
    console.log("kww 长度   :", String(creds.kww || "").length);
    console.log("UA         :", String(creds.user_agent || "").slice(0, 70));
  } catch (err) {
    console.log("=== 失败，用时", Date.now() - t0, "ms ===");
    console.log("错误:", err && err.message);
  } finally {
    await login.close().catch(() => {});
  }
}

app.whenReady().then(async () => {
  await main();
  app.quit();
}).catch((err) => {
  console.error(err);
  app.quit();
});
