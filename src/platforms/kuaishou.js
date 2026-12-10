"use strict";

/**
 * 快手直播间弹幕抓取器。
 *
 * 快手当前有两条弹幕通道，能力不同：
 *
 * - **WebSocket 通道**（本模块主通道）：能下发评论 / 礼物 / 点赞 / 观看人数，
 *   但需要 ``/live_api/liveroom/websocketinfo`` 返回的 token 与地址，
 *   而该接口要求登录态 Cookie（含 ``kww`` 风控签名头）；匿名会话恒返回
 *   ``result=2``。
 * - **HTTP feed 通道**（本模块辅助）：移动端网页的评论 feed，匿名可用，
 *   但**实测已不再下发评论**——所有房间（游戏 / 秀场）的
 *   ``liveStreamFeeds`` 都是空数组，只有 ``currentWatchingCount`` 与游标
 *   在动。所以它现在只用来补充在线人数与拉取间隔。
 *
 * ⚠️ 早先版本注释里写的「游戏直播间的评论不走 feed 通道」已经不准确：
 * 实测**秀场房间的 feed 通道同样为空**，评论已全部迁到 WebSocket 通道。
 *
 * 本模块因此：
 * 1. 从直播房间页解析 ``liveStreamId``（每次开播都会变，未开播时不存在）；
 * 2. 用登录态 Cookie + ``kww`` 换取 WebSocket 地址与 token，换取
 *    ``liveStreamId`` 绑定的 token 后连接房间，收 protobuf 推送；
 * 3. 并行轮询 ``/wap/live/feed``，只取在线人数与拉取间隔；
 * 4. 把两类消息统一翻译成 LiveEvent。
 *
 * **group 号陷阱**：服务端下发的 websocket 地址形如
 * ``wss://livejs-ws.kuaishou.cn/group4``，group 号**随房间变化**且与
 * ``liveStreamId`` 绑定。用错 group 会「握手成功、心跳正常、一条弹幕都不推」。
 * 所以本模块只使用服务端当次下发的地址，并在超时收不到推送时主动重连。
 */

const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const { EventKind, createEvent } = require("../events");
const { lookupType, lookupEnum } = require("./protobuf");
const { KuaishouBrowserLogin, KuaishouLoginError } = require("./kuaishou-login");
const { restoreWindow } = require("./window");

const PROTO_FILE = "kuaishou.proto";
const PKG = "KuaiShouPack";

/** 移动端 UA，feed 接口会校验。 */
const MOBILE_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36";

/** 桌面端 UA，房间页的 SSR 数据只在桌面端 UA 下下发。 */
const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** feed 接口主地址与备用地址。 */
const FEED_HOSTS = [
  "https://livev.m.chenzhongtech.com/wap/live/feed",
  "https://m.gifshow.com/wap/live/feed",
];

/** 房间页地址。 */
const ROOM_URL = "https://live.kuaishou.com/u/{room}";

/** 拉取间隔的合法区间（秒）。 */
const MIN_PULL_CYCLE = 1;
const MAX_PULL_CYCLE = 10;
const DEFAULT_PULL_CYCLE = 3;

/** 人数文本转数字时处理的单位。 */
const COUNT_UNITS = { w: 10000, 万: 10000, k: 1000, 千: 1000 };

/** 礼物表接口（无需鉴权，可拿到礼物 id -> 名称）。 */
const GIFTS_URL = "https://live.kuaishou.com/live_api/emoji/allgifts";

/** websocketinfo 接口，返回 token 与 websocket 地址。 */
const WS_INFO_URL = "https://live.kuaishou.com/live_api/liveroom/websocketinfo";

/**
 * 服务端未下发地址时使用的默认 websocket 地址。
 *
 * 实测服务端下发的字段名是 ``websocketUrls``（小写 s），值形如
 * ``wss://livejs-ws.kuaishou.cn/group11``。这里做兜底，**group 号要跟
 * 服务端一致**——连错 group 会连上但不推送该房间的弹幕。
 */
const DEFAULT_WS_URLS = [
  "wss://livejs-ws.kuaishou.cn/group11",
  "wss://livejs.kuaishou.com/group11",
];

/** 生成 pageId 用的字符集。 */
const PAGE_ID_CHARSET = "bjectSymhasOwnProp-0123456789ABCDEFGHIJKLMNQRTUVWXYZ_dfgiklquvxz";

/**
 * 强制刷新凭据的最小间隔（秒）。
 *
 * WebSocket 取 token 连续失败时会请求刷新，但刷新本身要发探测请求——
 * 间隔太短会被快手判成高频探测，反而把有效会话搞坏。
 */
const MIN_FORCED_REFRESH_INTERVAL = 20;

/**
 * 消息去重时间窗（秒）。
 *
 * 登录态下 HTTP feed 与 WebSocket 两条通道并存，同一条评论会被两条通道
 * 先后下发。窗口取 8 秒以覆盖绝大多数重复对。
 */
const DEDUP_WINDOW = 8000;

/** 去重指纹缓存上限，超过后按时间窗清理过期项。 */
const DEDUP_CACHE_LIMIT = 2000;

/**
 * WebSocket 连上后，等待首个推送帧的最长时间（毫秒）。
 *
 * group 号跟 liveStreamId 绑定，用错 group 会「握手成功、心跳正常、
 * 一条弹幕都不推」。超过这个时间还没收到推送，就主动断开重连，
 * 让重新取到的地址有机会纠正过来。
 */
const WS_PUSH_TIMEOUT = 45000;

/**
 * 同一原因下重复提示「WebSocket 不可用」的最小间隔（毫秒）。
 *
 * 取 5 分钟——既能在故障持续时定期提醒，又不会刷屏。
 */
const WS_UNAVAILABLE_REMINDER_INTERVAL = 5 * 60 * 1000;

/**
 * 两次自动重新登录尝试之间的最小间隔（毫秒）。
 *
 * 与登录超时（默认 300 秒）同量级——用户没在超时内完成登录时，
 * 不该马上又拉起一个浏览器。
 */
const RELOGIN_MIN_INTERVAL = 5 * 60 * 1000;

/** 可被打断的 sleep。 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      if (signal) signal.removeListener("stop", finish);
      resolve();
    }
    if (signal) signal.once("stop", finish);
  });
}

/** 轻量停止信号。 */
class StopSignal {
  constructor() {
    this.stopped = false;
    this._listeners = [];
  }

  on(event, fn) {
    this._listeners.push({ event, fn, once: false });
  }

  once(event, fn) {
    this._listeners.push({ event, fn, once: true });
  }

  removeListener(event, fn) {
    this._listeners = this._listeners.filter((l) => !(l.event === event && l.fn === fn));
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const l of this._listeners) {
      if (l.once) this.removeListener(l.event, l.fn);
      try {
        l.fn();
      } catch {
        /* 忽略 */
      }
    }
    this._listeners = [];
  }
}

class KuaishouFetcher {
  /**
   * @param {{room: string, config: object, onEvent: Function}} options
   */
  constructor(options = {}) {
    this.platform = "kuaishou";
    this.room = String(options.room || "");
    this.config = options.config || {};
    this.onEvent = options.onEvent || (() => {});

    this.userAgent = this.config.user_agent || MOBILE_USER_AGENT;
    this.liveStreamId = "";
    this.cursor = "";
    this.pullCycle = DEFAULT_PULL_CYCLE;
    this.lastWatchingCount = -1;
    this.giftNames = new Map();
    /** 是否已停止：停止后不再派发事件（避免「停止监听」后还转发尾巴消息）。 */
    this.stopped = false;

    this.ws = null;
    this.wsTask = null;
    // WebSocket 通道可用性：cookie 与 kww 缺一不可（判据见 _hasWsCredentials）
    this.wsEnabled = this._hasWsCredentials();
    this.tokenCache = null;
    /** WebSocket 通道取 token 失败时置位，由主流程执行凭据刷新。 */
    this.refreshRequested = false;
    /** 上次取 token 失败的原因，用于给用户不同的指引。 */
    this._wsFailureReason = "";
    /** 失败类型：rejected=会话被拒（需重新登录）/ network=网络异常（重试即可）。 */
    this._wsFailureKind = "";
    /** 上次提示「WebSocket 不可用」的原因与时间，用于限流提示。 */
    this._wsNoticeReason = "";
    this._wsNoticeAt = 0;
    /** 上次尝试重新登录的时间戳，避免频繁拉起浏览器。 */
    this._lastReloginAt = 0;
    /** 正在进行的重新登录任务，避免重复拉起浏览器。 */
    this._reloginTask = null;

    this.login = null;
    this.browserLoginEnabled = this.config.browser_login !== false;
    this.browserUserDataDir = path.resolve(this.config.user_data_dir || "./.ks_profile");
    this.browserHeadless = Boolean(this.config.headless);
    this.browserBackgroundMode = String(this.config.background_mode || "minimize");
    this.loginTimeout = Number(this.config.login_timeout) || 300;
    this.credentialRefreshInterval = Number(this.config.credential_refresh_interval) || 60;

    /** 双通道消息去重：内容指纹 -> 最近投递时间戳。 */
    this.seenEvents = new Map();

    /**
     * 本次 WebSocket 连接是否收到过推送帧。
     *
     * 用于判断「连上了但收不到弹幕」——多半是 websocket 地址的 group 号
     * 与当前流不匹配。连上 ≠ 地址对。
     */
    this._wsGotFeedPush = false;

    this.signal = new StopSignal();
    this._seq = 0;
  }

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                            */
  /* ------------------------------------------------------------------ */

  /** 构造并派发一条事件。 */
  emit(kind, fields = {}) {
    // 停止之后不再派发：否则「停止监听」之后还会把尾巴消息转发出去
    if (this.stopped) return null;
    const event = createEvent(this.platform, this.room, kind, fields);
    try {
      this.onEvent(event);
    } catch (err) {
      console.warn(`[kuaishou] 事件回调执行失败: ${err.message}`);
    }
    return event;
  }

  /** 派发一条错误事件。 */
  emitError(message) {
    return this.emit(EventKind.ERROR, { content: message });
  }

  /* ------------------------------------------------------------------ */
  /* 扫码登录                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * 是否已有可用于 WebSocket 通道的凭据（Cookie 与 kww 缺一不可）。
   *
   * cookie 与 kww 都要有——只有 cookie 没有 kww 时服务端会判成异常流量。
   * 两处都要查：配置（``config.json``）与凭据文件（``ks_creds.json``）。
   *
   * 凭据文件这一路很关键：**打包版的数据目录和源码目录是分开的**，
   * 扫码登录成功后凭据先落在凭据文件里，配置可能还没同步。
   */
  _hasWsCredentials() {
    const creds = this._readCredentials();
    const cookie = String(creds.cookie || "").trim();
    const kww = String(creds.kww || "").trim();
    return Boolean(cookie && kww);
  }

  /**
   * 读取当前可用的凭据。
   *
   * 配置里的优先（用户在管理页手工填的更可信），
   * 配置里缺的部分用凭据文件补上。
   *
   * @returns {{cookie: string, kww: string}}
   */
  _readCredentials() {
    let cookie = String(this.config.cookie || "").trim();
    let kww = String(this.config.kww || "").trim();

    const credsFile = this.config.creds_file;
    if (!credsFile || !fs.existsSync(credsFile)) return { cookie, kww };
    try {
      const data = JSON.parse(fs.readFileSync(credsFile, "utf-8"));
      if (!cookie) cookie = String((data && data.cookie) || "").trim();
      if (!kww) kww = String((data && data.kww) || "").trim();
    } catch (err) {
      console.debug(`[kuaishou] 凭据文件读取失败: ${err.message}`);
    }
    return { cookie, kww };
  }

  /** 取一份已有的登录态 cookie（优先配置，其次凭据文件）。 */
  _existingCookie() {
    const cookie = String(this.config.cookie || "").trim();
    if (cookie) return cookie;

    const credsFile = this.config.creds_file;
    if (!credsFile || !fs.existsSync(credsFile)) return "";
    try {
      const data = JSON.parse(fs.readFileSync(credsFile, "utf-8"));
      return String((data && data.cookie) || "").trim();
    } catch (err) {
      console.debug(`[kuaishou] 凭据文件读取失败: ${err.message}`);
      return "";
    }
  }

  /** 打开浏览器让用户扫码登录，成功后写入凭据。 */
  async _browserLogin() {
    if (!this.browserLoginEnabled) {
      console.info("[kuaishou] 未启用浏览器扫码登录（kuaishou.browser_login=false）");
      return false;
    }

    this.emit(EventKind.SYSTEM, {
      content:
        "需要快手登录态才能抓取礼物 / 点赞，正在打开浏览器：" +
        "https://live.kuaishou.com/（点右上角「登录」会出现扫码框）",
    });

    const login = new KuaishouBrowserLogin({
      room: this.room,
      userDataDir: this.browserUserDataDir,
      headless: this.browserHeadless,
      timeout: this.loginTimeout,
      backgroundMode: this.browserBackgroundMode,
      liveStreamId: this.liveStreamId,
      cookie: this._existingCookie(),
      onStatus: (msg) => this.emit(EventKind.STATUS, { content: msg }),
      shouldStop: () => this.signal.stopped,
    });
    this.login = login;

    let creds = null;
    try {
      creds = await login.waitForLogin();
    } catch (err) {
      const message = err instanceof KuaishouLoginError ? err.message : `快手扫码登录异常：${err.message}`;
      console.warn(`[kuaishou] 快手扫码登录失败: ${message}`);
      this.emit(EventKind.SYSTEM, {
        content:
          `快手扫码登录未完成：${message}。` +
          "评论通道不受影响，仍在正常抓取；礼物 / 点赞需要登录成功后才会恢复。",
      });
      this.login = null;
      return false;
    }

    // 写入内存中的配置，WebSocket 通道立即可用
    this.config.cookie = creds.cookie || "";
    if (creds.kww) this.config.kww = creds.kww;
    if (creds.user_agent) this.config.room_user_agent = creds.user_agent;
    this.wsEnabled = true;
    // 凭据变了，旧的 token 绑定的是旧会话，必须丢弃
    this.tokenCache = null;

    // 落盘：供下次启动直接复用
    login.saveCredentials(creds, {
      configPath: this.config.config_path,
      credsFile: this.config.creds_file,
    });

    this.emit(EventKind.STATUS, { content: "已获取快手登录凭据，正在建立 WebSocket 通道…" });
    // 登录后才拿到完整 cookie，用它重新拉一次礼物名表
    await this._loadGiftNames();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 房间信息                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * 从房间页解析 ``liveStreamId``，每次开播都会变。
   *
   * SSR 数据里的 ``liveStream`` 结构会随房间状态变化：
   *
   * - 开播时：``"liveStream":{"id":"FEpZG4_xaOk","poster":...}``
   * - 未开播时：``"liveStream":{"playUrls":{...},"url":"https://m.gifshow.com/fw/live/undefined"}``
   *
   * 所以这里不能只靠一条正则——匹配不到时要看 ``isLiving`` 才能区分
   * 「房间没开播」和「房间号写错了」，这两种情况给用户的指引完全不同。
   */
  async getLiveStreamId() {
    if (this.liveStreamId) return this.liveStreamId;

    const headers = {
      "User-Agent": this.config.room_user_agent || DESKTOP_USER_AGENT,
      Referer: ROOM_URL.replace("{room}", this.room),
    };
    const cookie = this.config.cookie;
    if (cookie) headers.Cookie = cookie;

    const resp = await fetch(ROOM_URL.replace("{room}", this.room), {
      headers,
      signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) throw new Error(`房间页返回 HTTP ${resp.status}`);
    const text = (await resp.text()).replace(/\\u002F/g, "/");

    const match = text.match(/"liveStream"\s*:\s*\{\s*"id"\s*:\s*"([^"]+)"/);
    if (!match) {
      // 区分「未开播」与「房间号不存在」，给出可操作的提示
      const isLiving = /"isLiving"\s*:\s*true/.test(text);
      if (!isLiving) {
        throw new Error(
          `房间 ${this.room} 当前未开播，没有弹幕可抓取。` +
            "请确认主播是否正在直播，或在管理页确认房间号是否正确。",
        );
      }
      throw new Error(
        `未找到 liveStreamId，房间 ${this.room} 可能已下播或页面结构已变更`,
      );
    }
    this.liveStreamId = match[1];
    console.debug(`[kuaishou] liveStreamId=${this.liveStreamId}`);
    return this.liveStreamId;
  }

  /* ------------------------------------------------------------------ */
  /* 主流程                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * 启动抓取。
   *
   * **主通道是 WebSocket**——实测快手的评论已经不再经 HTTP feed 通道下发：
   * 所有房间（游戏 / 秀场）的 feed 响应里 ``liveStreamFeeds`` 恒为空数组，
   * 只有 ``currentWatchingCount`` 和游标在动。评论、礼物、点赞全部走 WS。
   *
   * 所以这里把两者分工明确：
   *
   * - **WebSocket**（主）：评论 / 礼物 / 点赞 / 观看人数（``displayWatchingCount``）
   * - **HTTP feed**（辅）：只补充在线人数与拉取间隔，评论一律忽略
   *
   * 匿名会话拿不到 WS token（``websocketinfo`` 返回 ``result=2``），所以
   * **没有登录态就一条弹幕都收不到**——这种情况下必须明确告知用户，
   * 而不是让它空转看起来像在正常工作。
   */
  async start() {
    const liveStreamId = await this.getLiveStreamId();
    this.emit(EventKind.STATUS, { content: `已连接直播间，liveStreamId=${liveStreamId}` });

    await this._loadGiftNames();

    try {
      // 凭据不足时走浏览器扫码登录
      if (!this._hasWsCredentials()) {
        const ok = await this._browserLogin();
        if (!ok) {
          this.emit(EventKind.SYSTEM, {
            content:
              "未能获取快手登录态，无法抓取弹幕。快手的评论 / 礼物 / 点赞全部通过 " +
              "WebSocket 通道下发，而该通道必须登录（匿名会被服务端拒绝）。" +
              "请在管理页重新登录快手后重试。",
          });
          // 没有 WS 通道就没有弹幕，feed 轮询没有意义——直接结束，
          // 免得看起来像在正常抓取却一条数据都没有
          return;
        }
      }

      if (this.wsEnabled) {
        this.wsTask = this._runWebsocket();
      } else {
        this.emit(EventKind.SYSTEM, {
          content:
            "快手的弹幕必须通过 WebSocket 通道抓取，需要登录态 Cookie" +
            "（登录时需含 kww 签名头）。当前未登录，无法抓取。",
        });
        return;
      }

      // kww 有时效，浏览器还在后台时定期刷新凭据
      await this._feedLoop(liveStreamId);
    } finally {
      await this._closeBrowser();
    }
  }

  /** 停止抓取。 */
  async stop() {
    // 先置停止标记：停止后到达的消息不再派发
    this.stopped = true;
    this.signal.stop();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* 忽略 */
      }
      this.ws = null;
    }
    if (this.wsTask) {
      try {
        await this.wsTask;
      } catch {
        /* 忽略 */
      }
      this.wsTask = null;
    }
  }

  /** 关闭扫码登录用的浏览器。 */
  async _closeBrowser() {
    const login = this.login;
    this.login = null;
    if (!login) return;
    try {
      await login.close();
    } catch {
      /* 关闭失败可忽略 */
    }
  }

  /** 把收起的浏览器窗口恢复到前台。 */
  async restoreWindow() {
    if (this.login) return this.login.restoreWindow();
    return restoreWindow(null, this.browserUserDataDir);
  }

  /* ------------------------------------------------------------------ */
  /* feed 轮询                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * 轮询 feed 接口，输出评论与人数统计。
   *
   * 顺带定期刷新浏览器里的凭据——``kww`` 有时效，过期后 WebSocket 通道就断了。
   */
  async _feedLoop(liveStreamId) {
    let lastRefresh = Date.now();
    while (!this.signal.stopped) {
      // WebSocket 通道取 token 失败时会请求刷新凭据
      if (this.refreshRequested) {
        this.refreshRequested = false;
        lastRefresh = await this._refreshCredentialsIfDue(lastRefresh, true);
      }

      let payload = null;
      try {
        payload = await this._fetchFeed(liveStreamId);
      } catch (err) {
        console.warn(`[kuaishou] feed 拉取失败: ${err.message}`);
        this.emitError(`feed 拉取失败: ${err.message}`);
        await sleep(5000, this.signal);
        continue;
      }

      if (!payload) {
        await sleep(this.pullCycle * 1000, this.signal);
        continue;
      }

      this._handlePayload(payload);
      // 必须回写——否则时间戳不前进，刷新会退化成每轮一次
      lastRefresh = await this._refreshCredentialsIfDue(lastRefresh);
      await sleep(this.pullCycle * 1000, this.signal);
    }
  }

  /**
   * 到点就重新导出凭据，返回下次刷新的时间戳。
   *
   * ``force`` 为真时忽略间隔立即刷新——但仍受最小间隔保护，
   * 连续失败时不能把探测频率拉满。
   */
  async _refreshCredentialsIfDue(lastRefresh, force = false) {
    if (!this.login) return lastRefresh;
    const now = Date.now();
    const elapsed = (now - lastRefresh) / 1000;
    if (force) {
      if (elapsed < MIN_FORCED_REFRESH_INTERVAL) return lastRefresh;
    } else if (elapsed < this.credentialRefreshInterval) {
      return lastRefresh;
    }

    let creds = null;
    try {
      creds = await this.login.refreshCredentials();
    } catch (err) {
      console.debug(`[kuaishou] 刷新快手凭据失败: ${err.message}`);
      creds = null;
    }
    if (!creds) return now;

    // 只在拿到**已验证**的凭据后才覆盖配置
    const newCookie = creds.cookie || "";
    if (newCookie) {
      const oldCookie = String(this.config.cookie || "");
      this.config.cookie = newCookie;
      if (newCookie !== oldCookie) this.tokenCache = null;
    }
    if (creds.kww) this.config.kww = creds.kww;
    if (this.config.creds_file) {
      this.login.saveCredentials(creds, { credsFile: this.config.creds_file });
    }
    console.debug("[kuaishou] 已刷新快手凭据");
    return now;
  }

  /**
   * 按内容指纹去重后投递事件，重复返回 null。
   *
   * 两条通道对同一个人的用户 ID 体系不同：feed 通道给纯数字 ``userId``，
   * WS 通道给字母数字混合的 ``principalId``，**不能拿 user_id 做指纹**。
   * 弹幕用「昵称 + 内容」做指纹——这两项跨通道一致。
   */
  _emitOnce(kind, fields = {}) {
    const nickname = String(fields.nickname || "");
    const content = String(fields.content || "");
    let identity;
    if (kind === EventKind.CHAT) {
      identity = [nickname, content];
    } else {
      identity = [
        String(fields.user_id || ""),
        nickname,
        content,
        String(fields.gift_id || ""),
      ];
    }
    const fingerprint = `${kind}\u0000${identity.join("\u0000")}`;
    const now = Date.now();

    const last = this.seenEvents.get(fingerprint);
    if (last !== undefined && now - last < DEDUP_WINDOW) {
      console.debug(`[kuaishou] 重复消息已过滤: ${fingerprint}`);
      return null;
    }
    this.seenEvents.set(fingerprint, now);
    if (this.seenEvents.size > DEDUP_CACHE_LIMIT) {
      for (const [key, time] of this.seenEvents) {
        if (now - time >= DEDUP_WINDOW) this.seenEvents.delete(key);
      }
    }
    return this.emit(kind, fields);
  }

  /* ------------------------------------------------------------------ */
  /* feed 拉取                                                           */
  /* ------------------------------------------------------------------ */

  /** 请求一次 feed 接口；主地址失败时回退到备用地址。 */
  async _fetchFeed(liveStreamId) {
    const params = new URLSearchParams({ liveStreamId });
    if (this.cursor) params.set("cursor", this.cursor);

    const headers = {
      "User-Agent": this.userAgent,
      Accept: "application/json, text/plain, */*",
      Referer: "https://livev.m.chenzhongtech.com/",
    };
    const cookie = this.config.cookie;
    if (cookie && String(cookie).trim()) headers.Cookie = String(cookie).trim();

    let lastError = null;
    for (const host of FEED_HOSTS) {
      try {
        const resp = await fetch(`${host}?${params.toString()}`, {
          headers,
          signal: AbortSignal.timeout(20000),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const payload = KuaishouFetcher._parsePayload(await resp.text());
        if (!payload) throw new Error("feed 响应不是合法 JSON");
        if (String(payload.result) !== "1") {
          // 服务端明确拒绝，换地址也没有意义
          throw new Error(`feed 被拒绝: result=${payload.result}`);
        }
        return payload;
      } catch (err) {
        lastError = err;
        console.debug(`[kuaishou] feed 地址 ${host} 失败: ${err.message}`);
      }
    }
    throw lastError || new Error("所有 feed 地址均不可用");
  }

  /**
   * 解析 feed 响应。
   *
   * 响应体是「装着 JSON 的 JSON 字符串」，最多套 3 层；外层还可能是
   * ``data`` 对象。
   */
  static _parsePayload(text) {
    let payload = text;
    for (let i = 0; i < 3; i += 1) {
      if (typeof payload !== "string") break;
      try {
        payload = JSON.parse(payload);
      } catch {
        return null;
      }
    }
    if (payload && typeof payload === "object" && payload.data && typeof payload.data === "object") {
      payload = payload.data;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return payload;
  }

  /* ------------------------------------------------------------------ */
  /* 响应处理                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * 处理一次 feed 响应：更新游标、拉取间隔与在线人数。
   *
   * **评论不再从 feed 通道来**——实测所有房间的 ``liveStreamFeeds`` 都是空数组，
   * 评论 / 礼物 / 点赞统一由 WebSocket 通道下发。所以这里只取人数，
   * feed 条目按「兼容处理」留着：万一快手把评论放回来也能收到。
   */
  _handlePayload(payload) {
    const cursor = payload.cursor;
    if (cursor) this.cursor = cursor;

    const cycle = payload.pullCycleSeconds;
    if (typeof cycle === "number") {
      this.pullCycle = Math.max(MIN_PULL_CYCLE, Math.min(MAX_PULL_CYCLE, Math.floor(cycle)));
    } else {
      this.pullCycle = DEFAULT_PULL_CYCLE;
    }

    const watching = payload.currentWatchingCount;
    if (watching && String(watching).trim()) {
      const count = KuaishouFetcher._parseCount(String(watching).trim());
      // 人数文本粒度粗（"2w"），只在解析后的数值变化时上报，避免刷屏
      if (count !== this.lastWatchingCount) {
        this.lastWatchingCount = count;
        this.emit(EventKind.STATS, {
          content: `当前观看人数: ${watching}`,
          count,
          online: count,
          extra: { viewer_notice: true },
        });
      }
    }

    // 兼容路径：目前实测为空，但保留以防快手把评论放回 feed 通道
    const feeds = payload.liveStreamFeeds || [];
    for (const feed of feeds) {
      this._handleFeed(feed);
    }
  }

  /** 把单条 feed 翻译成事件（兼容路径，见 {@link _handlePayload}）。 */
  _handleFeed(feed) {
    if (!feed || typeof feed !== "object") return;
    const feedType = String(feed.type || "").toLowerCase();
    const content = String(feed.content || "").trim();
    const author = feed.author || {};
    const nickname = String(author.userName || "").trim() || "快手用户";
    const userId = String(author.userId || "");

    if (feedType === "comment") {
      if (!content) return;
      this._emitOnce(EventKind.CHAT, { user_id: userId, nickname, content });
    } else if (feedType === "gift" || feedType === "giftfeed") {
      this._emitOnce(EventKind.GIFT, {
        user_id: userId,
        nickname,
        gift_name: content,
        gift_count: Number(feed.count) || 1,
        gift_id: String(feed.giftId || ""),
        extra: { gift_id: String(feed.giftId || "") },
      });
    } else if (feedType === "like" || feedType === "likefeed") {
      // 快手把用户点赞称为「点亮」，但统一归到 like 事件
      this._emitOnce(EventKind.LIKE, { user_id: userId, nickname, count: 1 });
    } else if (feedType === "notice" || feedType === "systemnotice") {
      this._emitOnce(EventKind.SYSTEM, { content });
    } else {
      console.debug(`[kuaishou] 未处理的 feed 类型: ${feed.type}`);
    }
  }

  /** 把 ``5.6w`` / ``1,234`` 这类人数文本转成整数。 */
  static _parseCount(text) {
    const cleaned = String(text).replace(/,/g, "").replace(/\+/g, "").trim();
    for (const [unit, factor] of Object.entries(COUNT_UNITS)) {
      if (cleaned.endsWith(unit)) {
        const value = Number.parseFloat(cleaned.slice(0, -unit.length));
        return Number.isFinite(value) ? Math.round(value * factor) : 0;
      }
    }
    const value = Number.parseFloat(cleaned);
    return Number.isFinite(value) ? Math.round(value) : 0;
  }

  /* ------------------------------------------------------------------ */
  /* 礼物表                                                              */
  /* ------------------------------------------------------------------ */

  /** 加载礼物 id -> 名称映射，失败不影响抓取。 */
  async _loadGiftNames() {
    const headers = {
      "User-Agent": this.config.room_user_agent || DESKTOP_USER_AGENT,
      Referer: ROOM_URL.replace("{room}", this.room),
      Accept: "application/json, text/plain, */*",
    };
    const cookie = this.config.cookie;
    if (cookie) headers.Cookie = cookie;
    try {
      const resp = await fetch(GIFTS_URL, { headers, signal: AbortSignal.timeout(20000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const body = await resp.json();
      const data = body.data || {};
      this.giftNames = new Map();
      for (const [gid, info] of Object.entries(data)) {
        if (info && typeof info === "object") {
          this.giftNames.set(String(gid), info.giftName || "");
        }
      }
      console.debug(`[kuaishou] 已加载 ${this.giftNames.size} 个礼物名称`);
    } catch (err) {
      console.debug(`[kuaishou] 礼物表加载失败: ${err.message}`);
    }
  }

  /* ------------------------------------------------------------------ */
  /* WebSocket 通道（礼物 / 点赞）                                       */
  /* ------------------------------------------------------------------ */

  /** 读取 ``kww`` 风控签名头（配置项 → kww 文件）。 */
  _readKww() {
    const kww = this.config.kww;
    if (kww) return String(kww).trim();

    const kwwFile = this.config.kww_file;
    if (kwwFile && fs.existsSync(kwwFile)) {
      try {
        return fs.readFileSync(kwwFile, "utf-8").trim();
      } catch (err) {
        console.warn(`[kuaishou] 读取 kww 文件失败: ${err.message}`);
      }
    }
    return "";
  }

  /**
   * 取 websocket 地址与 token。
   *
   * 顺序：凭据文件热重载 → 请求 ``websocketinfo`` 接口 → 失败时回退到
   * 配置里缓存的 ``ws_token`` / ``ws_url``。
   */
  async _getWsInfo() {
    // 凭据文件里可能有刚更新的 cookie / kww
    this._reloadCredentials();

    if (this.tokenCache) return this.tokenCache;

    const cachedUrl = this.config.ws_url;
    const cachedToken = this.config.ws_token;
    const forceRefresh = Boolean(this.config.refresh_token);

    const headers = {
      "User-Agent": this.config.room_user_agent || DESKTOP_USER_AGENT,
      Referer: ROOM_URL.replace("{room}", this.room),
      Accept: "application/json, text/plain, */*",
      Origin: "https://live.kuaishou.com",
    };
    const cookie = this.config.cookie;
    if (cookie) headers.Cookie = cookie;
    const kww = this._readKww();
    if (kww) headers.kww = kww;
    headers["x-pc-live-next-request-id"] = this.config.request_id || `ks-${Date.now()}`;

    let data = null;
    try {
      const liveStreamId = await this.getLiveStreamId();
      const url = `${WS_INFO_URL}?liveStreamId=${encodeURIComponent(liveStreamId)}`;
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const body = await resp.json();
      data = (body && body.data) || {};
    } catch (err) {
      console.warn(`[kuaishou] 获取 websocket 信息失败: ${err.message}`);
      // 网络层面的失败：缓存 token 可能还有效，兜底继续用
      this._wsFailureReason = `网络异常（${err.message}）`;
      this._wsFailureKind = "network";
      this.refreshRequested = true;
      return this._fallbackWsInfo(cachedUrl, cachedToken, forceRefresh);
    }

    // 注意字段名：服务端返回的是 ``websocketUrls``（小写 s）
    const urls = data.websocketUrls || data.webSocketUrls || [];
    const token = data.token || "";
    if (!token) {
      const result = data.result;
      if (result === 400002) {
        this._wsFailureReason = "服务端要求人机验证（result=400002），当前登录态已被风控拦截";
      } else if (result === 2) {
        this._wsFailureReason = "服务端拒绝当前会话（result=2），登录态已失效";
      } else {
        this._wsFailureReason = `websocketinfo 接口未下发 token（result=${result}）`;
      }
      // 会话被明确拒绝——只有重新登录才能恢复
      this._wsFailureKind = "rejected";
      console.info(`[kuaishou] ${this._wsFailureReason}，仅能抓取评论`);
      // 服务端明确拒绝了当前会话，请求主流程刷新凭据后再试
      this.refreshRequested = true;
      return null;
    }
    if (!urls.length) {
      // 服务端偶尔只返回 token 而不带地址，使用默认地址
      urls.push(...DEFAULT_WS_URLS);
      console.info("[kuaishou] 本次响应未带 websocket 地址，使用默认地址");
    }
    this.tokenCache = { url: urls[0], token };
    // 让内存里的缓存也保持最新，作为下次取 token 失败时的兜底
    this.config.ws_url = urls[0];
    this.config.ws_token = token;
    // 记下这份凭据绑定的是哪个流——group 号与 token 都跟 liveStreamId 走，
    // 换房间时必须重新取，不能沿用上一个房间的缓存
    this.config.ws_live_stream_id = this.liveStreamId;
    // 落盘，让程序重启后仍能用这份凭据兜底
    this._persistWsCredentials();
    // 拿到了 token，说明会话恢复正常——清掉失败状态
    this._wsFailureReason = "";
    this._wsFailureKind = "";
    console.info(`[kuaishou] 已获取 websocket token，地址 ${urls[0]}`);
    return this.tokenCache;
  }

  /**
   * 把 WebSocket 凭据写回配置文件。
   *
   * 连带记录 ``ws_live_stream_id``——没有它就无法判断缓存属于哪个流，
   * 重启后的兜底就可能用错 group 号。
   */
  _persistWsCredentials() {
    const configPath = this.config.config_path;
    if (!configPath || !fs.existsSync(configPath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      if (!data.kuaishou || typeof data.kuaishou !== "object") return;
      data.kuaishou.ws_url = this.config.ws_url;
      data.kuaishou.ws_token = this.config.ws_token;
      data.kuaishou.ws_live_stream_id = this.config.ws_live_stream_id;
      fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
    } catch (err) {
      console.debug(`[kuaishou] 写入 websocket 凭据失败: ${err.message}`);
    }
  }

  /**
   * 实时取 token 失败时，回退到配置里缓存的 token。
   *
   * **必须校验缓存绑定的 liveStreamId**——group 号（``group4`` / ``group10`` /
   * ``group11`` …）和 token 都是按流下发的，用错流的缓存会「连得上但一条弹幕都
   * 不推」，比直接失败更难排查。流不匹配（或者压根没记录属于哪个流）就不回退。
   */
  _fallbackWsInfo(cachedUrl, cachedToken, forceRefresh) {
    if (forceRefresh || !(cachedUrl && cachedToken)) return null;
    // 缓存不是当前流的（或者是旧配置、没记录属于哪个流），不能用
    if (!this.liveStreamId || this.config.ws_live_stream_id !== this.liveStreamId) {
      console.info(
        "[kuaishou] 缓存的 websocket 凭据不属于当前流，不回退（group 号与 token 都按流下发）",
      );
      return null;
    }
    console.info("[kuaishou] 回退使用配置中缓存的 websocket token");
    this.tokenCache = { url: cachedUrl, token: cachedToken };
    return this.tokenCache;
  }

  /** 生成 16 位随机 pageId 后缀 + 时间戳。 */
  static _generatePageId() {
    let suffix = "";
    for (let i = 0; i < 16; i += 1) {
      suffix += PAGE_ID_CHARSET[Math.floor(Math.random() * PAGE_ID_CHARSET.length)];
    }
    return `${suffix}_${Date.now()}`;
  }

  /** 维持 websocket 连接，断线后自动重连。 */
  async _runWebsocket() {
    let attempt = 0;
    let tokenFailures = 0;

    while (!this.signal.stopped) {
      const info = await this._getWsInfo();
      if (!info) {
        tokenFailures += 1;
        await this._handleWsUnavailable(tokenFailures);
        const delay = Math.min(30, 2 ** Math.min(tokenFailures, 5));
        console.info(`[kuaishou] ${delay} 秒后重试获取 websocket token`);
        await sleep(delay * 1000, this.signal);
        continue;
      }
      tokenFailures = 0;

      attempt += 1;
      if (attempt > 1) console.info(`[kuaishou] 第 ${attempt} 次尝试重连 WebSocket`);
      this.emit(EventKind.STATUS, { content: "WebSocket 通道已连接" });

      const closed = await this._connectWebsocketOnce(info);
      if (this.signal.stopped) break;

      // 连接断开后丢弃缓存的 token，重新获取（顺带刷新 cookie/kww）
      this.tokenCache = null;
      this._reloadCredentials();
      const delay = Math.min(30, 2 ** Math.min(attempt, 5));
      console.info(`[kuaishou] ${delay} 秒后重连 WebSocket`);
      await sleep(delay * 1000, this.signal);
      if (closed === undefined) break;
    }
  }

  /**
   * WebSocket 通道拿不到 token 时的处理。
   *
   * 关键点：**光重试没有意义**。服务端拒绝的是**会话本身**，
   * 而会话只有两条恢复路径——
   *
   * 1. 配置里本来就没有凭据 → {@link KuaishouBrowserLogin} 拉起浏览器重新扫码；
   * 2. 配置里有凭据但已失效 → 必须让用户**重新登录**。
   *
   * 第 2 种情况原先只会打一条「后台自动重试」的提示，而重试用的是
   * **同一份已被拒绝的凭据**，永远不可能成功——用户看到提示却无事可做。
   * 现在改为：明确告知需要重新登录，并自动拉起浏览器扫码流程。
   *
   * @param {number} tokenFailures 连续取 token 失败的次数
   */
  async _handleWsUnavailable(tokenFailures) {
    const reason = this._wsFailureReason || "服务端拒绝当前会话";
    const rejected = this._wsFailureKind === "rejected";
    const now = Date.now();

    // 同一种原因只在间隔到期后再提示一次，避免每 2~30 秒刷屏
    const remind =
      this._wsNoticeReason !== reason ||
      now - (this._wsNoticeAt || 0) >= WS_UNAVAILABLE_REMINDER_INTERVAL;
    this._wsNoticeReason = reason;
    this._wsNoticeAt = now;

    if (remind) {
      this.emit(EventKind.SYSTEM, {
        content: rejected
          ? "WebSocket 通道未开启，暂时无法获取弹幕。" +
            `原因：${reason}。` +
            "需要**重新登录快手**才能恢复——当前登录态已被服务端拒绝，" +
            "继续用同一份凭据重试不会成功。"
          : "WebSocket 通道未开启，暂时无法获取弹幕。" +
            `原因：${reason}。程序会自动重试。`,
      });
    }

    // 网络故障重试就好，别去打扰用户；会话被拒才需要重新登录
    if (!rejected) return;

    // 首次失败就给用户明确指引，别让他干等
    if (tokenFailures === 1) {
      this.emit(EventKind.SYSTEM, {
        content:
          "正在自动打开浏览器，请在快手页面完成登录（登录后会自动继续抓取礼物 / 点赞）。" +
          "若页面要求滑块验证，请手动完成——程序不会绕过验证。",
      });
    }

    // 后台触发重新登录，不阻塞这里的重试循环
    this._requestRelogin();
  }

  /**
   * 请求一次重新登录。
   *
   * 服务端已经拒绝当前会话时，只有重新登录能恢复。因此这里**不依赖
   * 配置里是否已有凭据**——凭据失效正是要重新登录的原因。
   *
   * 已有浏览器会话时优先复用它（刷新 kww 即可，成本最低）；
   * 没有才新建一次扫码登录流程。
   *
   * 登录要等用户扫码，可能长达 {@link loginTimeout} 秒，所以**在后台进行**，
   * 不阻塞 WebSocket 的重试循环——否则一次登录会冻住整个通道。
   */
  _requestRelogin() {
    if (!this.browserLoginEnabled) {
      // 不允许自动开浏览器时，至少把手动路径说清楚
      this.emit(EventKind.SYSTEM, {
        content:
          "未启用自动登录（kuaishou.browser_login=false）。" +
          "请手动登录快手后，把 cookie 与 kww 更新到 config.json 的 kuaishou 节，" +
          "程序会自动热重载并恢复 WebSocket 通道。",
      });
      return Promise.resolve(false);
    }

    // 已经在重新登录了，别重复拉起浏览器
    if (this._reloginTask) return this._reloginTask;

    const now = Date.now();
    if (now - (this._lastReloginAt || 0) < RELOGIN_MIN_INTERVAL) {
      return Promise.resolve(false);
    }
    this._lastReloginAt = now;

    this._reloginTask = this._doRelogin().finally(() => {
      this._reloginTask = null;
    });
    return this._reloginTask;
  }

  /** 真正执行一次重新登录。 */
  async _doRelogin() {
    // 已有浏览器会话 → 让它重新导出凭据（kww 有时效，刷新即可）
    if (this.login) {
      console.info("[kuaishou] 复用已有浏览器会话刷新快手凭据");
      const creds = await this.login.refreshCredentials();
      if (creds && creds.cookie) {
        this.config.cookie = creds.cookie;
        if (creds.kww) this.config.kww = creds.kww;
        this.tokenCache = null;
        console.info("[kuaishou] 已刷新快手凭据，重试获取 websocket token");
        return true;
      }
      console.info("[kuaishou] 凭据刷新未通过校验，稍后重试");
      return false;
    }

    // 还没有浏览器会话 → 走完整的扫码登录流程
    console.info("[kuaishou] 登录态被拒绝，拉起浏览器重新登录");
    const ok = await this._browserLogin();
    if (ok) {
      this.tokenCache = null;
      this.emit(EventKind.STATUS, { content: "快手重新登录成功，正在重连 WebSocket 通道…" });
    }
    return ok;
  }

  /** 建立一次 WebSocket 连接并维持到断开。 */
  _connectWebsocketOnce(info) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      let socket = null;
      try {
        socket = new WebSocket(info.url, {
          headers: { Cookie: this.config.cookie || "", Origin: "https://live.kuaishou.com" },
        });
      } catch (err) {
        console.warn(`[kuaishou] WebSocket 连接失败: ${err.message}`);
        finish(false);
        return;
      }
      this.ws = socket;

      let heartbeatTimer = null;
      // 每次连接都要重新判断「有没有收到推送」
      this._wsGotFeedPush = false;

      socket.on("open", async () => {
        try {
          const liveStreamId = await this.getLiveStreamId();
          const enterRoom = lookupType(PROTO_FILE, `${PKG}.CSWebEnterRoom`);
          const socketMessage = lookupType(PROTO_FILE, `${PKG}.SocketMessage`);
          const payloadType = lookupEnum(PROTO_FILE, `${PKG}.PayloadType`, "CS_ENTER_ROOM");
          const compressionNone = lookupEnum(PROTO_FILE, `${PKG}.SocketMessage.CompressionType`, "NONE");

          const enterPayload = enterRoom.encode(
            enterRoom.create({
              token: info.token,
              liveStreamId,
              pageId: KuaishouFetcher._generatePageId(),
            }),
          ).finish();

          const frame = socketMessage.encode(
            socketMessage.create({
              payloadType,
              compressionType: compressionNone,
              payload: enterPayload,
            }),
          ).finish();
          socket.send(frame);

          // 心跳：每 20 秒一次
          heartbeatTimer = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            try {
              const heartbeat = lookupType(PROTO_FILE, `${PKG}.CSWebHeartbeat`);
              const message = lookupType(PROTO_FILE, `${PKG}.SocketMessage`);
              const csHeartbeat = lookupEnum(PROTO_FILE, `${PKG}.PayloadType`, "CS_HEARTBEAT");
              const compressionNone = lookupEnum(
                PROTO_FILE,
                `${PKG}.SocketMessage.CompressionType`,
                "NONE",
              );
              const payload = heartbeat.encode(
                heartbeat.create({ timestamp: Date.now() }),
              ).finish();
              const data = message.encode(
                message.create({ payloadType: csHeartbeat, compressionType: compressionNone, payload }),
              ).finish();
              socket.send(data);
            } catch (err) {
              console.debug(`[kuaishou] 心跳发送失败: ${err.message}`);
            }
          }, 20000);
          if (heartbeatTimer.unref) heartbeatTimer.unref();
        } catch (err) {
          console.warn(`[kuaishou] 进房包发送失败: ${err.message}`);
        }
      });

      socket.on("message", (data, isBinary) => {
        try {
          this._handleWsMessage(Buffer.isBuffer(data) ? data : Buffer.from(data), isBinary);
        } catch (err) {
          console.debug(`[kuaishou] websocket 消息处理失败: ${err.message}`);
        }
      });

      socket.on("error", (err) => {
        console.warn(`[kuaishou] WebSocket 错误: ${err.message}`);
      });

      socket.on("close", () => {
        console.info("[kuaishou] WebSocket 连接已关闭");
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (this.ws === socket) this.ws = null;
        finish(true);
      });

      /**
       * 「连上但收不到数据」的兜底。
       *
       * 收到过 ``SC_FEED_PUSH`` 就说明地址（group）是对的，不用管。
       * 连上后长时间一个推送帧都没来，多半是 group 号跟流对不上——
       * 这时主动断开并换个地址重连，而不是干等着。
       */
      const pushWatchdog = setTimeout(() => {
        if (this._wsGotFeedPush || settled) return;
        console.warn(
          `[kuaishou] WebSocket 已连接但 ${WS_PUSH_TIMEOUT / 1000} 秒内没有收到任何推送，` +
            "可能是 websocket 地址的 group 号与当前流不匹配，主动重连",
        );
        try {
          socket.close();
        } catch {
          /* 忽略 */
        }
      }, WS_PUSH_TIMEOUT);
      if (pushWatchdog.unref) pushWatchdog.unref();
    });
  }

  /** 从凭据文件热重载 cookie / kww（重新登录后无需重启程序）。 */
  _reloadCredentials() {
    const credsFile = this.config.creds_file;
    if (!credsFile || !fs.existsSync(credsFile)) return;
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(credsFile, "utf-8"));
    } catch (err) {
      console.debug(`[kuaishou] 凭据文件读取失败: ${err.message}`);
      return;
    }
    if (!data) return;

    const cookie = data.cookie;
    const kww = data.kww;
    let changed = false;
    if (cookie && cookie !== this.config.cookie) {
      this.config.cookie = cookie;
      console.info("[kuaishou] 已热重载 cookie");
      changed = true;
    }
    if (kww && kww !== this.config.kww) {
      this.config.kww = kww;
      console.info("[kuaishou] 已热重载 kww");
      changed = true;
    }
    if (changed) {
      // 凭据变了，旧 token 绑定的是旧会话，必须重新换取
      this.tokenCache = null;
    }
  }

  /** 解析 websocket 推送帧。 */
  _handleWsMessage(message, isBinary = true) {
    // 服务端的拒绝通知是 **JSON 文本帧**（如 {"code":60,"type":"SC_ERROR"}），
    // 不是 protobuf。必须单独识别，否则会被当成 protobuf 解析失败而静默吞掉，
    // 用户只会看到「连上了却一条数据都没有」。
    if (isBinary === false) {
      const text = Buffer.isBuffer(message) ? message.toString("utf-8") : String(message);
      const trimmed = text.trim();
      if (trimmed.startsWith("{")) {
        let parsed = null;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          parsed = null;
        }
        if (parsed && parsed.type === "SC_ERROR") {
          console.warn(`[kuaishou] 服务端拒绝连接：code=${parsed.code}`);
          this.emitError(`快手 WebSocket 通道被拒绝（code=${parsed.code}）`);
        } else if (parsed) {
          console.debug(`[kuaishou] 收到文本帧：${trimmed.slice(0, 120)}`);
        }
        return;
      }
    }

    const socketMessage = lookupType(PROTO_FILE, `${PKG}.SocketMessage`);
    const feedPushType = lookupEnum(PROTO_FILE, `${PKG}.PayloadType`, "SC_FEED_PUSH");

    let frame = null;
    try {
      frame = socketMessage.decode(message);
    } catch (err) {
      console.debug(`[kuaishou] websocket 帧解析失败: ${err.message}`);
      return;
    }
    if (frame.payloadType !== feedPushType) return;

    // 收到推送帧 = 当前 websocket 地址（group）是对的
    this._wsGotFeedPush = true;

    const feedPush = lookupType(PROTO_FILE, `${PKG}.SCWebFeedPush`);
    let feed = null;
    try {
      feed = feedPush.decode(frame.payload);
    } catch (err) {
      console.debug(`[kuaishou] 推送内容解析失败: ${err.message}`);
      return;
    }

    for (const comment of feed.commentFeeds || []) {
      const user = comment.user || {};
      this._emitOnce(EventKind.CHAT, {
        user_id: user.principalId || "",
        nickname: user.userName || "",
        content: comment.content || "",
      });
    }

    // 快手的「点亮」就是用户的点赞动作（直播间爱心按钮）
    for (const like of feed.likeFeeds || []) {
      const user = like.user || {};
      this._emitOnce(EventKind.LIKE, {
        user_id: user.principalId || "",
        nickname: user.userName || "",
        count: 1,
      });
    }

    for (const gift of feed.giftFeeds || []) {
      const user = gift.user || {};
      const giftId = String(gift.giftId);
      this._emitOnce(EventKind.GIFT, {
        user_id: user.principalId || "",
        nickname: user.userName || "",
        gift_id: giftId,
        gift_name: this.giftNames.get(giftId) || "",
        gift_count: Number(gift.comboCount || gift.batchSize) || 0,
      });
    }

    for (const notice of feed.systemNoticeFeeds || []) {
      this._emitOnce(EventKind.SYSTEM, { content: notice.content || "" });
    }
  }
}

module.exports = { Fetcher: KuaishouFetcher, KuaishouFetcher };
