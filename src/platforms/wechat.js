"use strict";

/**
 * 微信视频号直播弹幕抓取器。
 *
 * 视频号没有对外公开的弹幕接口。可行路径是**旁听微信视频号管理后台**：
 * 后台 ``channels.weixin.qq.com/platform/live/liveBuild`` 会以长轮询方式请求
 * ``mmfinderassistant-bin/live/msg``，响应里带着直播间的评论、进场、礼物、
 * 点赞、等级提升等互动数据。
 *
 * 本模块用 Playwright 拉起一个可见的 Chromium（视频号后台必须扫码登录，
 * headless 容易被风控），拦截该接口的响应并解析成 LiveEvent。
 *
 * 协议要点（来自实测与公开逆向资料）：
 *
 * - 响应结构为 ``data.msgList``（普通消息）与 ``data.appMsgList``（业务消息），
 *   两条通道的类型字段不同：前者用 ``type``，后者用 ``msgType``。
 * - ``msgList``：``type=1`` 评论，``type=10005`` 用户进入。
 * - ``appMsgList``：``msgType=20009`` 单次送礼，``20013`` 连击送礼，
 *   ``20006`` 点赞，``20031`` 等级提升。
 * - 送礼与连击的细节藏在 ``payload`` 字段里，是 base64 编码的 JSON。
 * - 用户身份：评论 / 进场的 ``msgId`` 尾部有一段以 ``_o9h`` 开头的稳定标识，
 *   同一主播不同场次都不变，可作为跨场次的用户主键。
 */

const { EventKind, createEvent } = require("../events");
const { collapseWindow, restoreWindow } = require("./window");
const { buildLaunchOptions } = require("./browser");

/** 视频号直播后台地址（需扫码登录）。 */
const DEFAULT_SPY_URL = "https://channels.weixin.qq.com/platform/live/liveBuild";

/** 弹幕消息接口的特征路径。 */
const LIVE_MSG_PATH = "mmfinderassistant-bin/live/msg";

/** ``msgList`` 的 type 常量。 */
const MSG_TYPE_COMMENT = 1;
const MSG_TYPE_ENTER = 10005;

/** ``appMsgList`` 的 msgType 常量。 */
const APP_MSG_TYPE_GIFT = 20009;
const APP_MSG_TYPE_COMBO_GIFT = 20013;
const APP_MSG_TYPE_LIKE = 20006;
const APP_MSG_TYPE_LEVEL_UP = 20031;

/** 稳定用户标识在 msgId 中的固定前缀。 */
const OPENID_MARKER = "_o9h";

/** URL 需要连续稳定多少轮才采信「已登录」。 */
const URL_STABLE_ROUNDS = 3;

/**
 * 判断页面上是否**仍显示扫码登录界面**（返回 true 表示还在扫码，未登录）。
 *
 * 主判据是页面上还有没有扫码框。URL 不可靠——未登录时页面会先跳到
 * login.html，随后微信自己又跳回 /platform/live/liveBuild（重定向循环）。
 *
 * 不能依赖 ``document.body.innerText`` 的长度来判断页面是否渲染完成：
 * 登录后的直播控制台是画布式渲染，正文 innerText 可能只有几个字符，
 * 但 DOM 节点是齐全的；而跳转中的空白页几乎没有节点。
 *
 * 文案一律用码点传入，避免中文编码差异。
 */
const LOGIN_CHECK_SCRIPT = `() => {
    const codes = (s) => Array.from(s).map(c => c.charCodeAt(0)).join(',');
    const words = [
        String.fromCharCode(...codes('扫码登录').split(',').map(Number)),
        String.fromCharCode(...codes('微信扫码').split(',').map(Number)),
        String.fromCharCode(...codes('登录视频号助手').split(',').map(Number)),
        String.fromCharCode(...codes('请使用微信扫码').split(',').map(Number)),
    ];
    const hasWord = (doc) => {
        let text = '';
        try { text = (doc && doc.body && doc.body.innerText) || ''; } catch (e) { return false; }
        for (const w of words) {
            if (text.includes(w)) return true;
        }
        return false;
    };

    // 扫码框可能渲染在 iframe 里
    try {
        const frames = Array.from(document.querySelectorAll('iframe'));
        for (const f of frames) {
            const src = f.src || '';
            if (src.includes('login') || src.includes('qrcode')) return true;
            let inner = null;
            try { inner = f.contentDocument; } catch (e) { inner = null; }
            if (inner && hasWord(inner)) return true;
        }
    } catch (e) { /* ignore */ }

    // 二维码 / 扫码相关的 DOM 节点
    try {
        if (document.querySelector(
            '.qrcode, .qr-code, #qrcode, [class*="qrcode"], [class*="qr_code"], [class*="scan"], .login'
        )) return true;
    } catch (e) { /* ignore */ }

    try {
        const imgs = Array.from(document.querySelectorAll('img'));
        for (const img of imgs) {
            const src = img.src || '';
            const cls = img.className || '';
            if (src.includes('qrcode') || cls.includes('qrcode') || src.includes('qr_')) {
                return true;
            }
        }
    } catch (e) { /* ignore */ }

    if (hasWord(document)) return true;

    // 页面还处在跳转中的空白状态：DOM 几乎没渲染出来，
    // 此时既没有扫码框也没有后台界面，按「尚未登录」处理
    try {
        const nodes = document.querySelectorAll('*').length;
        if (nodes < 50) return true;
    } catch (e) { return true; }

    return false;
}`;

/** 点击「进入直播间」一类的入口。 */
const CLICK_ENTRY_SCRIPT = `(codes) => {
    const label = String.fromCharCode(...codes.split(',').map(Number));
    const isVisible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden'
            && style.display !== 'none'
            && style.opacity !== '0';
    };
    const nodes = Array.from(document.querySelectorAll(
        'a,button,span,div,i'
    ));
    // 优先精确匹配，其次匹配包含该文案的叶子节点
    const exact = nodes.find(el =>
        el.textContent && el.textContent.trim() === label
        && isVisible(el)
    );
    const hit = exact || nodes.find(el =>
        el.textContent && el.textContent.includes(label)
        && isVisible(el)
        && el.children.length === 0
    );
    if (!hit) return false;
    hit.click();
    return true;
}`;

/**
 * 从 ``msgId`` 中提取跨场次稳定的用户标识。
 *
 * 评论 / 进场消息的 ``msgId`` 形如
 * ``finderlive_usermsg_comment_..._o9hHn5apfwHL-RYrxochETS7NyDM``，
 * ``_o9h`` 之后的部分即稳定标识；取不到时返回空串。
 */
function decodeOpenid(msgId) {
  if (!msgId) return "";
  const index = msgId.indexOf(OPENID_MARKER);
  if (index < 0) return "";
  return msgId.slice(index + OPENID_MARKER.length);
}

/**
 * 解码 ``appMsgList`` 条目里的 base64 JSON 载荷。
 *
 * 解不出来时返回空对象——调用方应保留原始数据以便适配协议变更。
 */
function decodePayload(payload) {
  if (!payload) return {};
  let raw;
  try {
    raw = Buffer.from(String(payload), "base64").toString("utf-8");
  } catch (err) {
    console.debug(`[wechat] payload base64 解码失败: ${err.message}`);
    return {};
  }
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch (err) {
    console.debug(`[wechat] payload JSON 解析失败: ${err.message}`);
    return {};
  }
}

/**
 * 取条目里的联系人信息。
 *
 * 两条消息通道的用户字段路径不同：``msgList`` 用
 * ``finderLiveContact.contact``，``appMsgList`` 用 ``fromUserContact.contact``。
 */
function contact(item) {
  const keys = [
    "finderLiveContact",
    "fromUserContact",
    "userContact",
    "contact",
    "fromContact",
    "senderContact",
  ];
  for (const key of keys) {
    const node = item[key];
    if (node && typeof node === "object" && !Array.isArray(node)) {
      const inner = node.contact;
      if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner;
      // 有些版本直接把联系人字段平铺在节点里
      if ("nickname" in node || "username" in node || "openid" in node) return node;
    }
  }
  // 兜底：直接从条目平铺字段里取
  return item;
}

/** 取 ``(昵称, 用户名, 稳定标识)``。 */
function userFields(item) {
  const c = contact(item);
  const nickname = String(
    c.nickname || c.nickName || item.nickname || "",
  ).trim();
  const username = String(
    c.username ||
      c.userName ||
      c.openid ||
      c.openId ||
      c.id ||
      item.username ||
      "",
  ).trim();
  const msgId = String(item.msgId || item.msg_id || item.clientMsgId || "");
  const openid = decodeOpenid(msgId) || username;
  return { nickname, username, openid };
}

/** 返回第一个不是 null / undefined 的值。 */
function firstNotNone(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

/** 宽松地把各种类型转成整数。 */
function toInt(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Math.trunc(value);
  const parsed = Number.parseFloat(String(value).trim());
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

class WechatFetcher {
  /**
   * @param {{room: string, config: object, onEvent: Function}} options
   */
  constructor(options = {}) {
    this.platform = "wechat";
    this.room = String(options.room || "wechat-live");
    this.config = options.config || {};
    this.onEvent = options.onEvent || (() => {});

    this.spyUrl = this.config.spy_url || DEFAULT_SPY_URL;
    this.userDataDir = this.config.user_data_dir || "./.chrome_profile";
    this.headless = Boolean(this.config.headless);
    this.navigationTimeout = Number(this.config.navigation_timeout) || 60000;

    /** 已处理过的事件标识（区分消息通道，避免 seq=0 的点赞互相吞掉）。 */
    this.seenKeys = new Set();
    this.seenOrder = [];
    this.lastWatching = -1;
    /** 上次上报过的点赞总数，用于去重（长轮询每次响应都带着点赞数）。 */
    this.lastLike = -1;

    /** 待解析的弹幕接口响应（由 Playwright 回调入队，主循环消费）。 */
    this.responseQueue = [];
    this.context = null;
    this.page = null;
    this.stopped = false;
    /** 是否已完成登录。 */
    this.loggedIn = false;
    /** 是否观察到过登录页（扫码页）。 */
    this.sawLoginPage = false;
    /** URL 连续稳定的轮数，用于登录判定的防抖。 */
    this.urlStableCount = 0;
    /** 是否已收到直播间的真实数据（登录态有效的最可靠标志）。 */
    this.gotLiveData = false;
  }

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                            */
  /* ------------------------------------------------------------------ */

  /** 构造并派发一条事件。 */
  emit(kind, fields = {}) {
    const event = createEvent(this.platform, this.room, kind, fields);
    try {
      this.onEvent(event);
    } catch (err) {
      console.warn(`[wechat] 事件回调执行失败: ${err.message}`);
    }
    return event;
  }

  /** 派发一条错误事件。 */
  emitError(message) {
    return this.emit(EventKind.ERROR, { content: message });
  }

  /* ------------------------------------------------------------------ */
  /* 主流程                                                              */
  /* ------------------------------------------------------------------ */

  /** 启动浏览器并开始监听弹幕接口响应。 */
  async start() {
    // eslint-disable-next-line global-require
    const { chromium } = require("playwright");

    this.emit(EventKind.STATUS, {
      content: `正在启动浏览器，打开视频号直播后台：${this.spyUrl}`,
    });

    this.context = await chromium.launchPersistentContext(
      this.userDataDir,
      buildLaunchOptions(this.headless, { width: 1440, height: 900 }),
    );
    this.context.setDefaultTimeout(this.navigationTimeout);
    this.page = this.context.pages()[0] || (await this.context.newPage());

    // 拦截弹幕接口响应
    this.page.on("response", (response) => this._onResponse(response));

    try {
      await this.page.goto(this.spyUrl, { waitUntil: "domcontentloaded" });
    } catch (err) {
      console.warn(`[wechat] 打开后台页面失败: ${err.message}`);
    }

    this.emit(EventKind.SYSTEM, {
      content:
        `请在弹出的浏览器里扫码登录视频号助手（${this.spyUrl}），并进入正在直播的直播间。` +
        `登录态会保存在 ${this.userDataDir}，下次可直接复用。` +
        "程序会持续监听弹幕接口，收到消息即输出。",
    });

    try {
      // 等待登录；登录成功后按配置把浏览器收进后台
      await this._waitForLogin();

      // 保持浏览器存活，直到被停止。
      // 这里必须让 Playwright 的事件循环继续推进，否则 response 回调不触发。
      while (!this.stopped) {
        await this._drainResponseQueue();
        try {
          await this.page.waitForTimeout(300);
        } catch {
          // 页面可能已被关闭
          break;
        }
      }
      await this._drainResponseQueue();
    } finally {
      await this._cleanup();
    }
  }

  /** 停止抓取。 */
  async stop() {
    this.stopped = true;
  }

  /* ------------------------------------------------------------------ */
  /* 登录检测与窗口收起                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * 判断后台是否已登录（辅助判据）。
   *
   * 主判据是 {@link WechatFetcher#gotLiveData}——真正收到直播间数据才算
   * 登录成功。这个方法只作补充：URL 指向直播控制台、且页面上没有扫码框。
   */
  async _isLoggedIn() {
    if (!this.page) return false;
    let url = "";
    try {
      url = this.page.url() || "";
    } catch {
      return false;
    }
    if (!url) return false;

    // 还在登录页：未登录
    if (url.toLowerCase().includes("login")) {
      this.sawLoginPage = true;
      this.urlStableCount = 0;
      return false;
    }

    // 已回到直播控制台
    if (!WechatFetcher._isLiveControlUrl(url)) {
      this.urlStableCount = 0;
      return false;
    }

    // 页面上还挂着扫码框：说明其实还没登录
    try {
      if (await this.page.evaluate(LOGIN_CHECK_SCRIPT)) {
        this.urlStableCount = 0;
        return false;
      }
    } catch (err) {
      console.debug(`[wechat] 登录态校验失败: ${err.message}`);
      this.urlStableCount = 0;
      return false;
    }

    // URL 与页面状态都连续稳定，才采信「已登录」
    this.urlStableCount += 1;
    if (this.urlStableCount >= URL_STABLE_ROUNDS) {
      this.loggedIn = true;
      return true;
    }
    return false;
  }

  /** URL 是否指向视频号直播控制台。 */
  static _isLiveControlUrl(url) {
    const lowered = String(url).toLowerCase().replace(/\/+$/, "");
    if (!lowered.includes("channels.weixin.qq.com")) return false;
    return lowered.includes("/platform/live");
  }

  /**
   * 等待首次跳转落定。
   *
   * 打开 ``/platform/live/liveBuild`` 后，未登录会被**异步**重定向到
   * ``login.html``，随后微信又会跳回目标地址（重定向循环）。
   */
  async _settlePage(timeoutMs = 10000) {
    if (!this.page) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped) {
      try {
        await this.page.waitForTimeout(500);
      } catch {
        return;
      }
      let url = "";
      try {
        url = this.page.url() || "";
      } catch {
        return;
      }
      // 观察到登录页：说明确实发生过重定向
      if (url.toLowerCase().includes("login")) {
        this.sawLoginPage = true;
        return;
      }
    }
  }

  /**
   * 等待扫码登录，登录成功后收起浏览器窗口。
   *
   * 判据是**是否真的收到了直播间的数据**——也就是 ``live/msg``
   * 长轮询接口返回了成功响应。这是唯一可靠的信号。
   */
  async _waitForLogin() {
    await this._settlePage();

    if (await this._isLoggedIn()) {
      this.emit(EventKind.STATUS, { content: "检测到已登录的视频号后台" });
      await this._enterLiveRoom();
      await this._collapseWindow();
      return true;
    }

    if (this.headless) {
      // 无头模式下没有扫码入口，只能靠已有登录态
      this.emit(EventKind.SYSTEM, {
        content:
          "当前为无头模式，无法扫码登录。" +
          "请先用有头模式登录一次（登录态会保存），" +
          "之后即可用 headless=true 后台运行。",
      });
      return false;
    }

    this.emit(EventKind.STATUS, {
      content:
        "等待扫码登录视频号助手…登录成功后会跳回 " +
        `${this.spyUrl}，届时浏览器自动收起。`,
    });

    while (!this.stopped) {
      try {
        await this.page.waitForTimeout(500);
      } catch {
        return false;
      }

      // 已收到直播间数据：登录态有效
      if (this.gotLiveData) {
        this.emit(EventKind.STATUS, { content: "登录成功，正在收起浏览器窗口" });
        await this._collapseWindow();
        return true;
      }

      if (await this._isLoggedIn()) {
        this.emit(EventKind.STATUS, { content: "检测到已登录的视频号后台" });
        await this._enterLiveRoom();
        await this._collapseWindow();
        return true;
      }
    }
    return false;
  }

  /**
   * 登录后进入直播间，让后台开始下发弹幕长轮询。
   *
   * 注意：这里**不主动重新导航页面**——导航会打断已经开始的长轮询。
   */
  async _enterLiveRoom() {
    if (this.stopped) return;

    // 页面刚跳转过来时 DOM 可能还没渲染完，这里多试几轮
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.stopped) return;
      if (await this._clickLiveRoomEntry()) return;
      try {
        await this.page.waitForTimeout(1500);
      } catch {
        return;
      }
    }

    this.emit(EventKind.SYSTEM, {
      content:
        "未能自动进入直播间。若暂无弹幕，请在浏览器里手动点一下「进入直播间」——" +
        "收起窗口后同样可以操作（任务栏图标或按 Alt+Tab 切回）。",
    });
  }

  /** 尝试点击「进入直播间」一类的入口。成功返回 true。 */
  async _clickLiveRoomEntry() {
    for (const text of ["进入直播间", "开始直播", "进入直播"]) {
      let clicked = false;
      try {
        // 用码点序列传文案，避免中文在页面/JS 之间的编码差异
        const codes = Array.from(text).map((ch) => ch.codePointAt(0)).join(",");
        clicked = await this.page.evaluate(CLICK_ENTRY_SCRIPT, codes);
      } catch (err) {
        console.warn(`[wechat] 点击「${text}」失败: ${err.message}`);
        clicked = false;
      }
      if (clicked) {
        this.emit(EventKind.STATUS, { content: `已${text}` });
        try {
          await this.page.waitForTimeout(2000);
        } catch {
          /* 忽略 */
        }
        return true;
      }
    }
    return false;
  }

  /** 把收起的浏览器窗口恢复到前台。 */
  async restoreWindow() {
    return restoreWindow(this.page, this.userDataDir);
  }

  /** 登录成功后把浏览器窗口收进后台。 */
  async _collapseWindow() {
    const mode = String(this.config.background_mode || "minimize").toLowerCase();
    if (mode === "none" || mode === "off" || mode === "false") return;
    const normalized = mode === "hide" ? "hide" : "minimize";

    const ok = await collapseWindow(this.page, this.userDataDir, normalized);
    if (ok) {
      this.emit(EventKind.STATUS, {
        content: `浏览器${normalized === "hide" ? "已隐藏" : "已最小化"}到后台，抓取继续运行`,
      });
    } else {
      this.emit(EventKind.SYSTEM, {
        content: "未能自动收起浏览器窗口，可手动最小化；抓取不受影响。",
      });
    }
  }

  /** 关闭浏览器资源（可重复调用）。 */
  async _cleanup() {
    const context = this.context;
    this.page = null;
    this.context = null;
    if (!context) return;
    try {
      await context.close();
    } catch {
      /* 关闭失败可忽略 */
    }
  }

  /* ------------------------------------------------------------------ */
  /* 响应拦截                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Playwright 响应回调：只认弹幕接口，把响应丢进队列。
   *
   * 这里**不**直接解析响应体——真正的读取与解析放在主循环里做
   * （见 {@link WechatFetcher#_drainResponseQueue}），避免在回调里
   * 与页面生命周期竞争。
   */
  _onResponse(response) {
    let url = "";
    try {
      url = response.url();
    } catch {
      return;
    }
    if (!url.includes(LIVE_MSG_PATH)) return;
    this.responseQueue.push(response);
  }

  /** 取出排队的响应并解析。 */
  async _drainResponseQueue() {
    while (this.responseQueue.length) {
      const response = this.responseQueue.shift();
      let payload = null;
      try {
        if (response.status() !== 200) continue;
        payload = await response.json();
      } catch (err) {
        console.debug(`[wechat] 弹幕响应读取失败: ${err.message}`);
        continue;
      }

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      if (payload.errCode !== 0 && payload.errCode !== null && payload.errCode !== undefined) {
        console.debug(`[wechat] 弹幕接口返回错误: ${payload.errMsg}`);
        continue;
      }

      try {
        this.handleLiveData(payload);
      } catch (err) {
        console.error(`[wechat] 弹幕数据解析失败: ${err.message}`);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 数据解析                                                            */
  /* ------------------------------------------------------------------ */

  /** 解析一次弹幕接口响应并派发事件。 */
  handleLiveData(payload) {
    const data = payload.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;

    // 收到直播间的真实数据 = 登录态有效（最可靠的登录判据）
    this.gotLiveData = true;

    for (const item of data.msgList || []) {
      if (item && typeof item === "object") this._handleMsg(item);
    }

    for (const item of data.appMsgList || []) {
      if (item && typeof item === "object") this._handleAppMsg(item);
    }

    this._handleLiveInfo(data);
  }

  /** 处理 ``msgList`` 条目：评论 / 用户进入。 */
  _handleMsg(item) {
    let msgType = toInt(item.type);
    if (item.type === null || item.type === undefined || item.type === "") return;

    if (this._isDuplicate(item, `msg:${msgType}`)) return;

    const { nickname, username, openid } = userFields(item);
    const content = String(item.content || "").trim();
    const extra = openid ? { openid } : {};

    if (msgType === MSG_TYPE_COMMENT) {
      if (!content) return;
      this.emit(EventKind.CHAT, {
        user_id: username || openid,
        nickname,
        content,
        extra,
      });
    } else if (msgType === MSG_TYPE_ENTER) {
      this.emit(EventKind.MEMBER, {
        user_id: username || openid,
        nickname,
        extra,
      });
    } else {
      console.debug(`[wechat] 未处理的 msgList 类型: ${msgType}`);
    }
  }

  /** 处理 ``appMsgList`` 条目：礼物 / 连击 / 点赞 / 等级提升。 */
  _handleAppMsg(item) {
    let msgType = toInt(item.msgType);
    if (item.msgType === null || item.msgType === undefined || item.msgType === "") return;

    if (this._isDuplicate(item, `app:${msgType}`)) return;

    const { nickname, username, openid } = userFields(item);
    const payload = decodePayload(String(item.payload || ""));
    const extra = openid ? { openid } : {};

    if (msgType === APP_MSG_TYPE_GIFT || msgType === APP_MSG_TYPE_COMBO_GIFT) {
      const giftId = String(payload.reward_product_id || payload.product_id || "");
      const count = toInt(
        payload.reward_product_count || payload.combo_product_count || payload.product_count,
      );
      const value = toInt(
        payload.reward_amount_in_wecoin || payload.amount_in_wecoin || payload.reward_amount,
      );
      const giftName = String(
        payload.reward_product_name || payload.product_name || payload.gift_name || "",
      );
      extra.msg_type = msgType;
      extra.combo = msgType === APP_MSG_TYPE_COMBO_GIFT;
      extra.reward_amount_in_wecoin = value;
      this.emit(EventKind.GIFT, {
        user_id: username || openid,
        nickname,
        gift_id: giftId,
        gift_name: giftName,
        gift_count: count,
        gift_value: value,
        extra,
      });
    } else if (msgType === APP_MSG_TYPE_LIKE) {
      // 单条点赞事件的 payload 通常没有次数，按 1 次计
      const count =
        toInt(payload.like_count || payload.likeCount || payload.count) || 1;
      extra.msg_type = msgType;
      extra.like_total = Math.max(0, this.lastLike);
      extra.msg_id = String(item.msgId || item.clientMsgId || "");
      this.emit(EventKind.LIKE, {
        user_id: username || openid,
        nickname,
        content: "点赞",
        count,
        extra,
      });
    } else if (msgType === APP_MSG_TYPE_LEVEL_UP) {
      extra.from_level = payload.from_level || payload.old_level;
      extra.to_level = payload.to_level || payload.new_level;
      this.emit(EventKind.LEVEL_UP, {
        user_id: username || openid,
        nickname,
        extra,
      });
    } else {
      console.debug(`[wechat] 未处理的 appMsgList 类型: ${msgType}`);
    }
  }

  /**
   * 解析直播间状态：在线人数、点赞总数等。
   *
   * 视频号 ``live/msg`` 的真实字段（抓包实测）：
   *
   * - ``data.curOnlineCount``      —— 实时在线人数
   * - ``data.liveInfo.onlineCnt``  —— 同上，liveInfo 里的镜像字段
   * - ``data.curParticipantCount`` —— 累计观看人数
   * - ``data.curLikeCnt`` / ``data.liveInfo.likeCnt`` —— 点赞总数
   */
  _handleLiveInfo(data) {
    let liveInfo = data.liveInfo;
    if (!liveInfo || typeof liveInfo !== "object" || Array.isArray(liveInfo)) {
      liveInfo = data.live_info;
    }
    if (!liveInfo || typeof liveInfo !== "object" || Array.isArray(liveInfo)) {
      liveInfo = {};
    }

    // 实时在线人数
    const watching = firstNotNone(
      data.curOnlineCount,
      liveInfo.onlineCnt,
      liveInfo.watchingCount,
      liveInfo.onlineCount,
      liveInfo.watching_count,
    );
    if (watching !== null) {
      const count = toInt(watching);
      if (count && count !== this.lastWatching) {
        this.lastWatching = count;
        let content = `当前观看人数: ${count}`;
        const participants = toInt(data.curParticipantCount || 0);
        const extra = { viewer_notice: true };
        if (participants) {
          content += `, 累计观看人数: ${participants}`;
          extra.participants = participants;
        }
        this.emit(EventKind.STATS, { content, count, online: count, extra });
      }
    }

    // 点赞总数
    const totalLike = firstNotNone(
      data.curLikeCnt,
      liveInfo.likeCnt,
      liveInfo.likeCount,
      liveInfo.totalLikeCount,
      liveInfo.total_like_count,
    );
    if (totalLike !== null) {
      const likes = toInt(totalLike);
      // 长轮询每次响应都带着点赞数，值没变就不重复上报，避免刷屏
      if (likes && likes !== this.lastLike) {
        const delta = this.lastLike > 0 ? likes - this.lastLike : 0;
        this.lastLike = likes;
        let content = `点赞总数: ${likes}`;
        if (delta > 0) content += `（+${delta}）`;
        this.emit(EventKind.STATS, {
          content,
          total: likes,
          count: delta,
          extra: { like_total: true },
        });
      }
    }
  }

  /**
   * 按「通道 + 序号/消息 ID」去重。
   *
   * 早期版本只看 ``seq``，而 ``appMsgList`` 的点赞 / 礼物消息可能没有
   * ``seq`` 或全为 0，导致第一条之后的所有点赞都被当成重复丢掉。
   * 这里优先用 seq（非零），其次用 msgId / clientMsgId；两者都没有时
   * 不擅自去重——宁可偶尔重复，也不要吞掉真实互动。
   */
  _isDuplicate(item, channel = "") {
    const seq = item.seq === null || item.seq === undefined || item.seq === "" ? 0 : toInt(item.seq);
    const msgId = String(item.msgId || item.msg_id || item.clientMsgId || "").trim();

    let key = "";
    if (seq > 0) key = `${channel}|seq:${seq}`;
    else if (msgId) key = `${channel}|id:${msgId}`;
    else return false;

    if (this.seenKeys.has(key)) return true;
    this.seenKeys.add(key);
    this.seenOrder.push(key);
    if (this.seenKeys.size > 5000) {
      // 只保留最近 5000 条
      this.seenOrder = this.seenOrder.slice(-5000);
      this.seenKeys = new Set(this.seenOrder);
    }
    return false;
  }
}

module.exports = {
  Fetcher: WechatFetcher,
  WechatFetcher,
  decodeOpenid,
  decodePayload,
  DEFAULT_SPY_URL,
  LIVE_MSG_PATH,
};
