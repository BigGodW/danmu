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
const { EventStore, buildOnlineUpdates } = require("./store");
const { Monitor } = require("./monitor");
const { buildForwarder, DEFAULT_FORWARD_URL } = require("./forwarder");
const { readCredentialsFrom, writeCredentialsFile } = require("./credentials");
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
 * 迁移快手登录凭据（历史工具函数，**启动时已不再调用**）。
 *
 * 快手的登录态已改为每次启动从浏览器现取、只在内存里保存，
 * 不再从文件或其它目录导入。保留本函数仅为兼容既有测试与工具脚本。
 *
 * **背景**：打包版与源码版的数据目录是分开的——
 *
 * - 源码运行时用项目根目录；
 * - 打包后用 ``userData/data``（装到 Program Files 写不进去）。
 *
 * 于是源码版扫码登录得到的 cookie / kww 不会出现在打包版的数据目录里，
 * 打包版启动时就是「未登录」状态。而快手的弹幕**必须**登录才能抓
 * （匿名请求 ``websocketinfo`` 恒返回 ``result=2``），于是表现为
 * 「exe 版获取失败，npm start 正常」。
 *
 * 这里做一次性迁移：打包版首次启动、且自己没有凭据时，
 * 从源码目录（或 exe 同级的旧数据目录）导入已有的快手凭据。
 *
 * 只在**自己完全没有凭据**时才导入，不覆盖用户已有的登录态。
 *
 * @param {object} options
 * @param {Config} options.config 配置容器
 * @param {string} options.dataDir 当前数据目录
 * @param {string} options.baseDir 源码根目录
 * @param {boolean} [options.quiet] 不打印日志
 */
function migrateKuaishouCredentials(options = {}) {
  const { config, dataDir, baseDir, quiet } = options;
  const ks = config.section("kuaishou");
  const credsFile = ks.creds_file || path.join(dataDir, "ks_creds.json");

  // 已经有可用凭据就不动
  const hasCookie = String(ks.cookie || "").trim();
  const hasKww = String(ks.kww || "").trim();
  if (hasCookie && hasKww) return false;
  if (fs.existsSync(credsFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(credsFile, "utf-8"));
      if (String((data && data.cookie) || "").trim() && String((data && data.kww) || "").trim()) {
        return false;
      }
    } catch {
      /* 损坏的凭据文件按「没有凭据」处理 */
    }
  }

  // 候选来源：源码根目录、exe 同级目录、它们的上一级
  const candidates = [
    path.join(baseDir, "ks_creds.json"),
    path.join(baseDir, "config.json"),
  ];
  const exeDir = path.dirname(process.execPath);
  candidates.push(path.join(exeDir, "ks_creds.json"), path.join(exeDir, "config.json"));
  candidates.push(path.join(exeDir, "data", "ks_creds.json"));
  candidates.push(path.join(exeDir, "data", "config.json"));

  for (const candidate of candidates) {
    // 不从自己身上导入
    if (path.resolve(candidate) === path.resolve(credsFile)) continue;
    if (!fs.existsSync(candidate)) continue;

    const creds = readCredentialsFrom(candidate);
    if (!creds.cookie || !creds.kww) continue;

    config.set("kuaishou.cookie", creds.cookie);
    config.set("kuaishou.kww", creds.kww);
    config.set("kuaishou.creds_file", credsFile);
    if (creds.user_agent) config.set("kuaishou.room_user_agent", creds.user_agent);

    // 凭据文件也落一份，保证下次启动直接可用
    writeCredentialsFile(credsFile, creds);

    config.save();
    if (!quiet) {
      console.log(`[init] 已从 ${candidate} 导入快手登录凭据`);
    }
    return true;
  }
  return false;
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
  // 端口 0 表示「由系统分配临时端口」（测试用），不能被 || 当成未设置
  const portOption =
    options.port !== undefined && options.port !== null && options.port !== ""
      ? Number(options.port)
      : Number(process.env.PORT || 8787);
  const port = Number.isFinite(portOption) ? portOption : 8787;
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

  // 不再从源码目录 / 旧数据目录导入 cookie/kww：
  // 快手的登录态现在每次启动都由浏览器现取，只存在抓取器内存里。
  // migrateKuaishouCredentials() 保留为历史工具函数，但启动时不再调用。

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
      if (server) {
        // 本地抓取到的事件同样要带上 onlineUpdates，
        // 否则看板上的「实时在线人数」只认外部转发来的，永远不更新
        server.broadcast({
          type: "event",
          events: [stored],
          stats: store.stats(),
          onlineUpdates: buildOnlineUpdates([stored]),
        });
      }
      if (forwarder) forwarder.send(event);
    },
    // 房间停止后，把转发队列里该房间已排队的消息丢掉，
    // 否则「停止监听」之后服务器还会继续收到这个房间的弹幕
    onRoomStopped: (platform, room) => {
      // 该房间不会再有人数上报了，旧的在线人数作废，
      // 否则看板会一直显示「已经停掉的直播间还有几万人在线」
      store.clearRoomOnline(platform, room);
      if (server) {
        server.broadcast({
          type: "event",
          events: [],
          stats: store.stats(),
          // online 为 0 表示「该房间已没有在线人数」，前端据此移除这个房间
          onlineUpdates: [{ platform, room, online: 0, updatedAt: Date.now() }],
        });
      }
      if (forwarder) {
        const removed = forwarder.purgeRoom(platform, room);
        if (removed && !quiet) {
          console.log(`[init] ${platform}/${room} 已停止，丢弃待转发消息 ${removed} 条`);
        }
      }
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

module.exports = {
  startApp,
  DEFAULT_CONFIG,
  BASE_DIR,
  migrateKuaishouCredentials,
};
