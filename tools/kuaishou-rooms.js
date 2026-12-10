"use strict";

/**
 * 列出当前正在直播、且能通过 WebSocket 通道抓到弹幕的快手房间。
 *
 * 用途：快手房间离线时，SSR 里不会有 liveStream.id，无法取到弹幕。
 * 这个工具用浏览器打开直播首页，从渲染后的 DOM 里抓出在播房间，
 * 再逐个验证「能否换到 websocket token」——**token 才是能否抓弹幕的判据**。
 *
 * 注意：不要用 feed 接口的 ``liveStreamFeeds`` 判断。实测所有房间的 feed
 * 响应里该字段恒为空数组（评论已全部迁到 WebSocket 通道），用它判断会
 * 把所有房间都误判成「不可用」。
 *
 * 用法：
 *   node tools/kuaishou-rooms.js [个数]
 */

const { chromium } = require("playwright");
const { Fetcher } = require("../src/platforms/kuaishou");

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

/** 读取快手配置（可选）。 */
function loadKsConfig() {
  const file = path.join(ROOT, "config.json");
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")).kuaishou || {};
  } catch {
    return {};
  }
}

/** 打开直播首页，收集候选房间号。 */
async function collectCandidates(limit) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto("https://live.kuaishou.com/", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.waitForTimeout(5000);
    const hrefs = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/u/"]')].map((a) => a.getAttribute("href")),
    );
    const ids = [...new Set(hrefs.map((h) => String(h).replace("/u/", "").split("?")[0]))];
    return ids.filter(Boolean).slice(0, limit);
  } finally {
    await browser.close();
  }
}

async function main() {
  const limit = Number(process.argv[2]) || 8;
  const ks = loadKsConfig();
  const rooms = await collectCandidates(limit);
  console.log(`候选房间 ${rooms.length} 个，开始逐个验证 websocket 通道…\n`);

  const alive = [];
  for (const room of rooms) {
    const fetcher = new Fetcher({ room, config: { ...ks, room }, onEvent: () => {} });
    try {
      const sid = await fetcher.getLiveStreamId();
      // token 能否换到 = 能否抓弹幕
      const info = await fetcher._getWsInfo();
      if (!info) {
        console.log(
          `  ${room.padEnd(22)} liveStreamId=${sid.padEnd(14)} 不可用：` +
            `${fetcher._wsFailureReason || "未取到 token"}`,
        );
      } else {
        console.log(
          `  ${room.padEnd(22)} liveStreamId=${sid.padEnd(14)} 可用  ` +
            `地址=${info.url.replace("wss://", "")}`,
        );
        alive.push({ room, sid, url: info.url });
      }
    } catch (err) {
      console.log(`  ${room.padEnd(22)} 不可用：${err.message.slice(0, 70)}`);
    }
    await new Promise((r) => setTimeout(r, 700));
  }

  console.log("\n=== 可用房间 ===");
  if (!alive.length) {
    console.log("（本次没有能换到 token 的直播间——多半是登录态失效，请重新登录快手）");
    return;
  }
  for (const item of alive) {
    console.log(`${item.room}  liveStreamId=${item.sid}  ${item.url}`);
  }
}

main().catch((err) => {
  console.error("失败：", err);
  process.exit(1);
});
