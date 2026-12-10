"use strict";

/**
 * 快手抓取链路诊断脚本。
 *
 * 逐段跑通「取 liveStreamId → feed 拉取 → 换 websocket token → 连 WS 收帧」，
 * 打印每一步的原始结果与失败原因，便于定位「连上了但没数据」这类问题。
 *
 * 用法：
 *   node tools/kuaishou-debug.js [房间号]
 *
 * 凭据来源（按优先级）：
 *   1. 命令行环境变量 KS_COOKIE / KS_KWW
 *   2. config.json 的 kuaishou 节
 *   3. ks_creds.json
 */

const fs = require("fs");
const path = require("path");

const { Fetcher } = require("../src/platforms/kuaishou");

const ROOT = path.join(__dirname, "..");
const CONFIG_FILE = path.join(ROOT, "config.json");
const CREDS_FILE = path.join(ROOT, "ks_creds.json");

/** 读取配置。 */
function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
  } catch {
    return {};
  }
}

/** 读取凭据文件。 */
function loadCreds() {
  if (!fs.existsSync(CREDS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CREDS_FILE, "utf-8"));
  } catch {
    return {};
  }
}

function line(title) {
  console.log(`\n===== ${title} =====`);
}

async function main() {
  const room = process.argv[2] || "";
  const config = loadConfig();
  const creds = loadCreds();
  const ks = { ...(config.kuaishou || {}) };

  // 凭据合并：环境变量 > config.json > ks_creds.json
  if (process.env.KS_COOKIE) ks.cookie = process.env.KS_COOKIE;
  if (process.env.KS_KWW) ks.kww = process.env.KS_KWW;
  if (!ks.cookie && creds.cookie) ks.cookie = creds.cookie;
  if (!ks.kww && creds.kww) ks.kww = creds.kww;
  if (!room) ks.room = creds.room || "";

  const targetRoom = room || ks.room;
  if (!targetRoom) {
    console.error("请提供房间号：node tools/kuaishou-debug.js <房间号>");
    process.exit(1);
  }
  const finalRoom = targetRoom;

  console.log(`房间：${finalRoom}`);
  console.log(`cookie：${ks.cookie ? `${ks.cookie.length} 字符` : "（无）"}`);
  console.log(`kww：${ks.kww ? `${ks.kww.length} 字符` : "（无）"}`);
  console.log(`ws_token：${ks.ws_token ? "有" : "无"}`);

  const events = [];
  const fetcher = new Fetcher({
    room: finalRoom,
    config: { ...ks, room: finalRoom },
    onEvent: (e) => {
      events.push(e);
      const label = e.nickname ? `${e.nickname} ${e.content || ""}` : e.content || "";
      console.log(`  [事件] ${e.kind.padEnd(7)} ${label.slice(0, 80)}`);
    },
  });

  /* ---------- 1. liveStreamId ---------- */
  line("1. 取 liveStreamId");
  try {
    const id = await fetcher.getLiveStreamId();
    console.log(`✓ liveStreamId = ${id}`);
  } catch (err) {
    console.error(`✗ 失败：${err.message}`);
    console.error("  → 房间号可能不对、房间未开播，或快手改了页面结构。");
    return;
  }

  /* ---------- 2. feed 拉取 ---------- */
  line("2. 拉取 feed 接口（辅助通道，只用于在线人数）");
  try {
    const payload = await fetcher._fetchFeed(fetcher.liveStreamId);
    console.log(`✓ result=${payload.result}`);
    console.log(`  pullCycleSeconds=${payload.pullCycleSeconds}`);
    console.log(`  currentWatchingCount=${payload.currentWatchingCount}`);
    console.log(`  liveStreamFeeds 条数=${(payload.liveStreamFeeds || []).length}`);
    console.log("  注：评论已全部迁到 WebSocket 通道，这里条数为 0 是正常的");
  } catch (err) {
    console.error(`✗ 失败：${err.message}`);
    console.error("  → feed 接口被拒绝或网络不通，在线人数会缺失（弹幕不受影响）。");
  }

  /* ---------- 3. websocket token ---------- */
  line("3. 换 websocket token");
  try {
    const info = await fetcher._getWsInfo();
    if (!info) {
      console.error("✗ 没拿到 token（websocketinfo 拒绝当前会话）");
      console.error("  → 需要刷新登录态（kww 过期）或人工完成验证码。");
    } else {
      console.log(`✓ url = ${info.url}`);
      console.log(`  token = ${info.token.slice(0, 24)}...（${info.token.length} 字符）`);
    }
  } catch (err) {
    console.error(`✗ 失败：${err.message}`);
  }

  /* ---------- 4. WS 收帧 ---------- */
  line("4. 连 WebSocket 收帧（15 秒）");
  const wsTask = fetcher._runWebsocket();
  const timer = setTimeout(async () => {
    console.log(`\n===== 结果汇总 =====`);
    console.log(`收到事件 ${events.length} 条`);
    const byKind = {};
    for (const e of events) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    console.log(`按类型：${JSON.stringify(byKind)}`);
    await fetcher.stop();
    await wsTask.catch(() => {});
    process.exit(0);
  }, 15000);

  await wsTask.catch((err) => {
    console.error(`WS 任务异常：${err.message}`);
    clearTimeout(timer);
    process.exit(1);
  });
  clearTimeout(timer);
}

main().catch((err) => {
  console.error("诊断脚本异常：", err);
  process.exit(1);
});
