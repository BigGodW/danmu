"use strict";

/**
 * 视频号延迟实测（临时诊断脚本）。
 *
 * 直接测**端到端延迟**：从响应 body 读完到事件派发花了多久。
 * 这包含了队列等待 + 解析耗时，就是用户感受到的延迟。
 *
 * 同时统计长轮询的**响应间隔分布**——这决定了固有延迟下限：
 * 服务端多久回一次，客户端就最多快不了多少。
 *
 * 用法：node tools/wechat-latency.js [轮询秒数]
 */

const fs = require("fs");
const path = require("path");

const { WechatFetcher } = require("../src/platforms/wechat");

const ROOT = path.join(__dirname, "..");

function loadConfig() {
  try {
    const file = path.join(ROOT, "config.json");
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, "utf-8")).wechat || {};
  } catch {
    return {};
  }
}

/** 统计分位数。 */
function stats(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: sorted[0],
    p50: pick(0.5),
    p90: pick(0.9),
    max: sorted[sorted.length - 1],
    avg: Math.round(sum / sorted.length),
  };
}

function fmt(label, s) {
  if (!s) return `${label}：无样本`;
  return `${label}：n=${s.n} 最小=${s.min}ms 中位=${s.p50}ms p90=${s.p90}ms 最大=${s.max}ms 平均=${s.avg}ms`;
}

async function main() {
  const seconds = Number(process.argv[2]) || 90;
  const cfg = loadConfig();

  /** 消息 body 读完 → 事件派发 的延迟。 */
  const e2e = [];
  /** 响应到达间隔（体现服务端轮询节奏）。 */
  const respGaps = [];
  /** 队列等待（入队 → 被消费）。 */
  const queueWait = [];

  let lastRespAt = 0;

  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: cfg,
    onEvent: (e) => {
      if (e.kind !== "chat") return;
      const now = Date.now();
      // 最近一次「消息读完」的时刻作为起点
      const base = fetcher.__lastBodyReadyAt || now;
      e2e.push(now - base);
      console.log(`[事件] ${e.nickname || "?"}: ${e.content}  (延迟 ${now - base}ms)`);
    },
  });

  // 打点：响应到达
  const origOnResponse = fetcher._onResponse.bind(fetcher);
  fetcher._onResponse = (response) => {
    const t0 = Date.now();
    if (lastRespAt) respGaps.push(t0 - lastRespAt);
    lastRespAt = t0;
    return origOnResponse(response);
  };

  // 打点：入队（body 读完）
  const origPush = fetcher.responseQueue.push.bind(fetcher.responseQueue);
  fetcher.responseQueue.push = (item) => {
    if (item && item.enqueuedAt) fetcher.__lastBodyReadyAt = Date.now();
    return origPush(item);
  };

  // 打点：drain 消费时刻
  const origDrain = fetcher._drainResponseQueue.bind(fetcher);
  fetcher._drainResponseQueue = async () => {
    const now = Date.now();
    for (const item of fetcher.responseQueue) {
      if (item && item.enqueuedAt) queueWait.push(now - item.enqueuedAt);
    }
    return origDrain();
  };

  console.log(`启动测量，${seconds} 秒后停止…`);
  const timer = setTimeout(() => {
    fetcher.stopped = true;
  }, seconds * 1000);

  try {
    await fetcher.start();
  } catch (err) {
    console.error("测量异常：", err.message);
  }
  clearTimeout(timer);

  console.log(`\n===== 汇总 =====`);
  console.log(fmt("① 端到端（body读完→事件派发）", stats(e2e)));
  console.log(fmt("② 队列等待（入队→被消费）", stats(queueWait)));
  console.log(fmt("③ 响应到达间隔（服务端节奏）", stats(respGaps)));
}

main().catch((err) => {
  console.error("异常：", err);
  process.exit(1);
});
