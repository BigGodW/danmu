"use strict";

/**
 * Electron 宿主下的环境探针（与 tools/probe-env.js 对比用）。
 *
 * 用法：npx electron tools/probe-electron.js
 */

const { app } = require("electron");

app.whenReady().then(async () => {
  try {
    await require("./probe-env-lib")();
  } catch (err) {
    console.error("!! 失败:", err && (err.stack || err.message));
  }
  app.quit();
});
