"use strict";

/**
 * 视频号弹幕接口探测（临时诊断脚本）。
 *
 * 通过抓取器本体（已验证可用的路径）捕获 ``live/msg`` 的
 * **请求 URL / 请求头 / 请求体** 与 **响应体**，用于：
 *
 * - 确认请求参数里有没有轮询间隔、超时、游标等可调项；
 * - 摸清实际出现的消息类型（含代码里还没处理的）；
 * - 拿到 gift / like 消息的真实字段，验证 sec_openid 能否提取。
 *
 * 用法：node tools/wechat-probe.js [秒数]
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

/**
 * 浏览器 profile 目录。
 *
 * 默认用配置里的目录；但配置里的目录可能正被运行中的实例占用
 * （Chromium 的用户目录是独占的），这时可以用环境变量指向一份副本：
 *
 *   WECHAT_USER_DATA_DIR=/tmp/wx-profile node tools/wechat-probe.js 60
 */
function resolveUserDataDir(cfg) {
  const override = String(process.env.WECHAT_USER_DATA_DIR || "").trim();
  return path.resolve(override || cfg.user_data_dir || "./.chrome_profile");
}

async function main() {
  const seconds = Number(process.argv[2]) || 60;
  const base = loadConfig();
  const cfg = { ...base, user_data_dir: resolveUserDataDir(base) };
  console.log(`浏览器 profile：${cfg.user_data_dir}`);

  const types = new Map();
  let reqShown = 0;

  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: cfg,
    onEvent: () => {},
  });

  // 拦截原始 response：拿到请求侧信息
  const origOnResponse = fetcher._onResponse.bind(fetcher);
  fetcher._onResponse = (response) => {
    try {
      const url = response.url();
      if (url.includes("mmfinderassistant-bin/live/msg") && reqShown < 3) {
        reqShown += 1;
        const req = response.request();
        console.log(`\n===== 请求 #${reqShown} =====`);
        console.log(`URL: ${url}`);
        console.log(`method: ${req.method()}`);
        const headers = req.headers();
        const picked = {};
        for (const key of Object.keys(headers)) {
          if (/uin|username|finder|live|seq|token|referer/i.test(key)) {
            picked[key] = String(headers[key]).slice(0, 80);
          }
        }
        console.log(`请求头（相关）: ${JSON.stringify(picked, null, 2)}`);
        const body = req.postData();
        console.log(`请求体: ${body ? body.slice(0, 600) : "(无)"}`);
      }
    } catch (err) {
      console.log("探测请求失败:", err.message);
    }
    return origOnResponse(response);
  };

  // 记录消息类型与样本
  const origHandle = fetcher.handleLiveData.bind(fetcher);
  fetcher.handleLiveData = (payload) => {
    const data = (payload && payload.data) || {};
    for (const item of data.msgList || []) {
      const key = `msg:${item.type}`;
      if (!types.has(key)) types.set(key, item);
    }
    for (const item of data.appMsgList || []) {
      const key = `app:${item.msgType}`;
      if (!types.has(key)) types.set(key, item);
    }
    // 第一次拿到 liveInfo 时打印
    if (!fetcher.__liveInfoShown && data.liveInfo) {
      fetcher.__liveInfoShown = true;
      console.log("\n===== liveInfo =====");
      console.log(JSON.stringify(data.liveInfo).slice(0, 800));
    }
    return origHandle(payload);
  };

  const timer = setTimeout(() => {
    fetcher.stopped = true;
  }, seconds * 1000);

  try {
    await fetcher.start();
  } catch (err) {
    console.error("探测异常：", err.message);
  }
  clearTimeout(timer);

  console.log(`\n===== 消息类型汇总（${types.size} 种）=====`);
  for (const [key, item] of types) {
    const copy = { ...item };
    if (copy.payload) {
      try {
        copy.payload_decoded = JSON.parse(
          Buffer.from(String(copy.payload), "base64").toString("utf-8"),
        );
      } catch {
        copy.payload_decoded = "(解码失败)";
      }
      delete copy.payload;
    }
    console.log(`\n--- ${key} ---`);
    console.log(JSON.stringify(copy).slice(0, 900));
  }
}

main().catch((err) => {
  console.error("异常：", err);
  process.exit(1);
});
