"use strict";

/**
 * node-danmu 应用启动器。
 *
 * 把「起服务」的逻辑抽出来，供两种入口共用：
 *
 * - {@link module:index} —— 纯 Node 模式（``npm start``），开终端跑；
 * - {@link module:electron/main} —— Electron 模式（打包成独立 app），
 *   服务跑在 Electron 主进程里，窗口只负责显示管理页。
 *
 * 两者共用同一份服务代码，避免「打包版和开发版行为不一致」这种问题。
 */

const path = require("path");
const fs = require("fs");

const { Config } = require("./config");
const { RoomStore } = require("./rooms");
const { EventStore } = require("./store");
const { Monitor } = require("./monitor");
const { buildForwarder, DEFAULT_FORWARD_URL } = require("./forwarder");
const { createServer } = require("./server");

/** 项目根目录（源码运行时 = 本文件的上一级）。 */
const BASE_DIR = path.join(__dirname, "..");

/** 默认配置：首次启动时生成 config.json。 */
const DEFAULT_CONFIG = {
  douyin: {
    cookie: "",
    user_agent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
  },
  kuaishou: {
    cookie: "",
    kww: "",
    ws_token: "",
    ws_url: "",
    ws_live_stream_id: "",
    creds_file: "",
    user_agent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    browser_login: true,
    user_data_dir: "",
    headless: false,
    background_mode: "minimize",
    login_timeout: 300,
    credential_refresh_interval: 60,
  },
  wechat: {
    spy_url: "https://channels.weixin.qq.com/platform/live/liveBuild",
    user_data_dir: "",
    headless: false,
    navigation_timeout: 60000,
    background_mode: "minimize",
  },
  forward: {
    enabled: false,
    url: DEFAULT_FORWARD_URL,
    timeout: 3,
    min_interval: 0,
  },
};

/** 读取历史缓冲上限。 */
function readHistoryLimit() {
  const raw = process.env.MAX_EVENTS;
  if (raw === undefined || raw === null || raw === "") return 10000;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return 10000;
  return Math.floor(value);
}

/**
 * 启动应用。
 *
 * @param {object} [options]
 * @param {string} [options.dataDir] 数据目录（配置 / 房间 / 凭据 / 浏览器 profile）。
 *   打包成 app 后应指向用户数据目录，否则装到 Program Files 会写不进去。
 * @param {number} [options.port] 监听端口，默认 8787
 * @param {string} [options.host] 监听地址，默认 127.0.0.1（仅本机可访问）
 * @param {boolean} [options.quiet] 不打印启动横幅
 * @returns {Promise<object>} { config, store, monitor, server, address, close }
 */
async function startApp(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || BASE_DIR);
  const port = Number(options.port || process.env.PORT || 8787);
  const host = String(options.host || process.env.HOST || "127.0.0.1");
  const quiet = Boolean(options.quiet);

  fs.mkdirSync(dataDir, { recursive: true });

  const configFile = path.join(dataDir, "config.json");
  const roomsFile = path.join(dataDir, "rooms.json");

  // 默认配置里的路径要指向实际数据目录（打包后与源码目录不同）
  const defaults = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  defaults.kuaishou.creds_file = path.join(dataDir, "ks_creds.json");
  defaults.kuaishou.user_data_dir = path.join(dataDir, ".ks_profile");
  defaults.wechat.user_data_dir = path.join(dataDir, ".chrome_profile");

  const config = Config.load(configFile, { fallback: defaults });
  if (!fs.existsSync(configFile)) {
    config.save(configFile);
    if (!quiet) console.log(`[init] 已生成默认配置：${configFile}`);
  } else {
    // 配置文件已存在：把里面的相对路径补成绝对路径，
    // 否则换个工作目录启动就找不到浏览器 profile 了
    const ks = config.section("kuaishou");
    if (ks.creds_file && !path.isAbsolute(ks.creds_file)) {
      config.set("kuaishou.creds_file", path.join(dataDir, ks.creds_file));
    }
    if (ks.user_data_dir && !path.isAbsolute(ks.user_data_dir)) {
      config.set("kuaishou.user_data_dir", path.join(dataDir, ks.user_data_dir));
    }
    const wc = config.section("wechat");
    if (wc.user_data_dir && !path.isAbsolute(wc.user_data_dir)) {
      config.set("wechat.user_data_dir", path.join(dataDir, wc.user_data_dir));
    }
  }

  const roomStore = new RoomStore(roomsFile);
  const store = new EventStore(readHistoryLimit());

  let forwarder = buildForwarder(config);
  if (forwarder) {
    forwarder.start();
    if (!quiet) console.log(`[init] 转发已启用 → ${forwarder.url}`);
  }

  /** 广播函数在 server 创建后才有，这里用闭包延后取用。 */
  let server = null;

  const monitor = new Monitor({
    config,
    roomStore,
    onEvent: (event) => {
      const stored = store.push(event);
      if (server) server.broadcast({ type: "event", events: [stored], stats: store.stats() });
      if (forwarder) forwarder.send(event);
    },
  });

  server = createServer({
    store,
    monitor,
    config,
    getForwarder: () => forwarder,
    onForwardConfigChange: () => {
      if (forwarder) {
        forwarder.close();
        forwarder = null;
      }
      forwarder = buildForwarder(config);
      if (forwarder) {
        forwarder.start();
        if (!quiet) console.log(`[init] 转发设置已更新 → ${forwarder.url}`);
      }
    },
  });

  const address = await server.listen(port, host);

  const close = async () => {
    try {
      await monitor.dispose();
    } catch {
      /* 忽略 */
    }
    if (forwarder) forwarder.close();
    await server.close();
  };

  return { config, store, monitor, server, address, close, dataDir, configFile, roomsFile };
}

module.exports = { startApp, DEFAULT_CONFIG, BASE_DIR };
