"use strict";

/**
 * 快手链路探针（诊断用，不参与正式抓取）。
 *
 * 做两件事：
 * 1. 在**真实浏览器页面上下文里**发一次 feed 请求——页面自带 hxfalcon
 *    风控签名与完整设备环境。
 * 2. 用持久化 profile 打开直播间页面，监听真实建立的 WebSocket 与
 *    周期性 XHR，搞清楚官方现在用哪条通道下评论。
 *
 * ⚠️ 探针结论（2026-12 实测，已写进抓取器）：
 *   - feed 接口**正常**（``result=1``、游标推进、人数变化），但
 *     ``liveStreamFeeds`` 对**所有房间**都是空数组——评论已全部迁到
 *     WebSocket 通道。所以这里看到「条数=0」是正常的，不是 bug。
 *   - WebSocket 通道需要登录态（cookie + kww），匿名请求
 *     ``websocketinfo`` 恒返回 ``result=2``。
 *
 * 用法：
 *   node tools/kuaishou-probe.js <房间号> [profile目录]
 */

const path = require("path");
const { chromium } = require("playwright");

const { Fetcher } = require("../src/platforms/kuaishou");

const ROOT = path.join(__dirname, "..");
const DEFAULT_PROFILE = path.join(ROOT, ".ks_profile");

/** 移动端 UA，与抓取器保持一致。 */
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36";

function line(title) {
  console.log(`\n===== ${title} =====`);
}

/** 读取快手配置。 */
function loadKsConfig() {
  try {
    const file = path.join(ROOT, "config.json");
    const fs = require("fs");
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, "utf-8")).kuaishou || {};
  } catch {
    return {};
  }
}

/** 在页面上下文里发一次 feed 请求，返回解析后的条数。 */
async function probeFeedInPage(page, liveStreamId) {
  return page.evaluate(async (sid) => {
    const url = `https://livev.m.chenzhongtech.com/wap/live/feed?liveStreamId=${encodeURIComponent(sid)}`;
    const resp = await fetch(url, { headers: { Accept: "application/json, text/plain, */*" } });
    const text = await resp.text();
    let payload = text;
    for (let i = 0; i < 3; i += 1) {
      if (typeof payload !== "string") break;
      try {
        payload = JSON.parse(payload);
      } catch {
        break;
      }
    }
    if (payload && typeof payload === "object" && payload.data && typeof payload.data === "object") {
      payload = payload.data;
    }
    const feeds = (payload && payload.liveStreamFeeds) || [];
    return {
      status: resp.status,
      count: feeds.length,
      sample: feeds[0] ? JSON.stringify(feeds[0]).slice(0, 400) : "",
      watching: (payload && payload.currentWatchingCount) || "",
      keys: payload && typeof payload === "object" ? Object.keys(payload) : [],
    };
  }, liveStreamId);
}

async function main() {
  const room = process.argv[2] || "";
  const profile = process.argv[3] || DEFAULT_PROFILE;
  if (!room) {
    console.error("用法：node tools/kuaishou-probe.js <房间号> [profile目录]");
    process.exit(1);
  }

  const ks = loadKsConfig();
  const fetcher = new Fetcher({ room, config: { ...ks, room }, onEvent: () => {} });

  line("1. Node 侧取 liveStreamId");
  let sid = "";
  try {
    sid = await fetcher.getLiveStreamId();
    console.log(`✓ liveStreamId = ${sid}`);
  } catch (err) {
    console.error(`✗ 失败：${err.message}`);
    return;
  }

  line("2. 浏览器页面上下文里发 feed 请求");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
  });
  const ctx = await browser.newContext({
    userAgent: MOBILE_UA,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: "zh-CN",
  });
  if (ks.cookie) {
    const cookies = ks.cookie
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf("=");
        return { name: p.slice(0, i), value: p.slice(i + 1), domain: ".kuaishou.com", path: "/" };
      });
    await ctx.addCookies(cookies);
    console.log(`已注入 ${cookies.length} 条 cookie`);
  }

  const page = await ctx.newPage();
  try {
    const result = await probeFeedInPage(page, sid);
    console.log(`HTTP ${result.status}  评论条数=${result.count}  观看=${result.watching}`);
    console.log(`响应字段：${result.keys.join(", ")}`);
    if (result.sample) console.log(`示例：${result.sample}`);
  } catch (err) {
    console.error(`✗ 页面内 feed 请求失败：${err.message}`);
  }

  line("3. 打开直播间页面，观察真实通道");
  const wsSeen = [];
  const xhrSeen = [];
  page.on("websocket", (ws) => {
    wsSeen.push(ws.url());
    console.log(`[WS] ${ws.url()}`);
    ws.on("framereceived", (frame) => {
      const payload = String(frame.payload);
      console.log(`   <- ${payload.length} 字节: ${payload.slice(0, 100)}`);
    });
  });
  page.on("response", (resp) => {
    const type = resp.request().resourceType();
    if (type !== "xhr" && type !== "fetch") return;
    const url = resp.url();
    if (/radar|log-sdk|wlog|gdfp|ksapisrv|sentry|verification/i.test(url)) return;
    xhrSeen.push(url);
    console.log(`[${resp.status()}] ${url.slice(0, 200)}`);
  });

  try {
    await page.goto(`https://live.kuaishou.com/u/${room}`, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
  } catch (err) {
    console.log(`页面加载：${err.message}`);
  }
  await page.waitForTimeout(20000);

  const text = await page.evaluate(() => document.body.innerText.slice(0, 300)).catch(() => "");
  console.log(`\n页面文本：${text.replace(/\n+/g, " | ").slice(0, 300)}`);
  console.log(`\nWS 连接数：${wsSeen.length}`);
  console.log(`XHR 数：${xhrSeen.length}`);

  await browser.close();
}

main().catch((err) => {
  console.error("探针异常：", err);
  process.exit(1);
});
