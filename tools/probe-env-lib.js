"use strict";

/**
 * 探针主体（供 probe-env.js 与 probe-electron.js 共用）。
 */

const http = require("http");

function log(...args) {
  console.log(...args);
}

async function main() {
  log("=== 宿主信息 ===");
  log("execPath        :", process.execPath);
  log("versions.electron:", process.versions.electron || "(无)");
  log("versions.node    :", process.versions.node);
  log("cwd            :", process.cwd());
  log("LOCALAPPDATA   :", process.env.LOCALAPPDATA || "(无)");

  const { resolveBrowserChannels, buildLaunchOptions } = require("../src/platforms/browser");
  log("resolveBrowserChannels():", JSON.stringify(resolveBrowserChannels()));

  const { chromium } = require("playwright");
  log("playwright 已加载");

  const server = http.createServer((req, res) => {
    res.setHeader("Set-Cookie", "probe_token=abc123; Path=/");
    res.end("<html><body>probe</body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  let browser = null;
  try {
    browser = await chromium.launch({ headless: true });
    log("chromium 启动成功");

    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(base, { waitUntil: "domcontentloaded" });

    log("=== page.evaluate 行为 ===");
    const ua = await page.evaluate(() => navigator.userAgent);
    log("evaluate(UA) 类型:", typeof ua, "| 值长度:", String(ua || "").length);
    log("evaluate(UA) 值:", String(ua || "").slice(0, 80));

    const kwwLike = await page.evaluate(() => {
      try {
        const sec = window.kwpsec;
        if (!sec || typeof sec.getData !== "function") return "";
        return sec.getData() || "";
      } catch (e) {
        return "";
      }
    });
    log("evaluate(kww风格) 类型:", typeof kwwLike, "| 值:", JSON.stringify(kwwLike));

    const withArg = await page.evaluate((x) => ({ got: x, ok: true }), "hello");
    log("evaluate(带参):", JSON.stringify(withArg));

    log("=== context.cookies() 行为 ===");
    const cookies = await context.cookies();
    log("cookie 条数:", cookies.length);
    log("cookie 名称:", cookies.map((c) => c.name).join(",") || "(空)");

    log("=== 结果判定 ===");
    log("evaluate 是否返回 undefined:", ua === undefined ? "是（异常）" : "否（正常）");
    log("cookies 是否为空:", cookies.length === 0 ? "是（异常）" : "否（正常）");
  } catch (err) {
    log("!! 失败:", err && (err.stack || err.message));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
}

module.exports = main;
