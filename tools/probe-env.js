"use strict";

/**
 * 环境探针：在 Node 与 Electron 两种宿主下对比「取凭据」相关的关键行为。
 *
 * 用法：
 *   node tools/probe-env.js
 *   npx electron tools/probe-env.js
 *
 * 全部使用本地回环地址，不需要访问外网。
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

  // 本地回环站点：用来验证 cookie 读写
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

    // 模拟 exportKww 的写法：函数体内有 try/catch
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

    // 函数带参数 + 返回对象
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
    log("!! 失败:", err && err.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
