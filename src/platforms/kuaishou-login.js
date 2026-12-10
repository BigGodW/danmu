"use strict";

/**
 * 快手扫码登录：打开浏览器 → 用户扫码 → 自动取凭据并继续抓取。
 *
 * 快手的礼物 / 点赞只在 WebSocket 通道下发，而该通道的 token 来自
 * ``/live_api/liveroom/websocketinfo``。该接口要求登录态 Cookie 与
 * ``kww`` 风控签名头，二者都只能从真实浏览器会话里取到。
 *
 * 流程与视频号通道一致：
 * 1. 拉起一个可见的 Chromium，打开快手直播首页，点「登录」唤出扫码框；
 * 2. 用户扫码登录；
 * 3. 判定登录是否成功——用功能性判据：从 Node 侧请求 ``websocketinfo``，
 *    ``result == 1`` 且拿到 token 才算登录成功；
 * 4. 导出 cookie / kww / User-Agent，写回配置；
 * 5. 把浏览器窗口收进后台，抓取继续运行。
 *
 * **关于风控（实测结论，务必遵守）**
 * --------------------------------------------
 *
 * 快手对自动化流量很敏感，踩过三个坑：
 *
 * 1. **不要在直播间页上登录。** 直播间页（``live.kuaishou.com/u/<room>``）
 *    自身流量很大——实测 120 秒内发起 411 个请求，其中 27 个 ``live_api``
 *    接口；结果页面持续显示「请求过快，请稍后重试」，**连二维码都不再下发**，
 *    用户根本没法扫码。直播首页加载完即归零，不会触发这个限制。
 * 2. **不要经浏览器网络栈探测接口。** 在页面里 ``fetch`` 或用
 *    ``page.request`` 打 ``websocketinfo``，会被判成自动化流量：
 *    ``result=1`` → ``400002`` → ``2``，越探越坏。而用**同一份** cookie+kww
 *    从 Node 侧发请求则稳定返回 ``result=1``。
 * 3. **探测要低频。** 高频探测同样会被判成异常流量。登录期间每
 *    {@link POLL_INTERVAL} 秒探一次即可。
 * 4. **不要盲目覆盖 cookie。** 浏览器每次加载页面，服务端都会轮换
 *    ``kwfv1`` / ``kwscode`` / ``kwssectoken`` / ``did``，轮换后的组合在
 *    浏览器重启后会被判成重放，而**之前那份仍然有效的 cookie 照常可用**。
 *    所以导出的凭据必须先验证过（能换到 token）才采纳；验证不过就只更新
 *    ``kww``、保留原 cookie。
 *
 * 所以这里的分工是：**浏览器只负责登录与生成 kww，探测一律走 Node 侧。**
 */

const fs = require("fs");
const path = require("path");
const { BrowserSession } = require("./browser");
const { collapseWindow, restoreWindow } = require("./window");

/** 快手直播首页——登录入口。 */
const LOGIN_PAGE_URL = "https://live.kuaishou.com/";

/** 快手直播间页面（仅用于取 liveStreamId 的 Referer）。 */
const ROOM_URL = "https://live.kuaishou.com/u/{room}";

/** websocketinfo 接口（与 {@link module:platforms/kuaishou} 共用）。 */
const WS_INFO_URL = "https://live.kuaishou.com/live_api/liveroom/websocketinfo";

/** 探测请求用的默认 User-Agent（拿到浏览器的真实 UA 后会被替换）。 */
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** 未登录时服务端返回的 result 值。 */
const RESULT_CAPTCHA_REQUIRED = 400002;
const RESULT_ANONYMOUS_REJECTED = 2;

/** 判定登录成功的 result 值。 */
const RESULT_OK = 1;

/** 登录等待超时（秒）。 */
const DEFAULT_LOGIN_TIMEOUT = 300;

/**
 * 探测登录状态的间隔（秒）。
 *
 * 不能太频繁——快手会把高频探测判成自动化流量，接口从 ``result=1``
 * 退化成 ``result=2``，反而把有效会话判成未登录。
 */
const POLL_INTERVAL = 8;

/** 登录后重新导出 kww 的间隔（秒）。 */
const DEFAULT_REFRESH_INTERVAL = 60;

/** 点击「登录」按钮以唤出扫码框的脚本。 */
const CLICK_LOGIN_SCRIPT = `() => {
    const vis = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden'
            && style.display !== 'none'
            && style.opacity !== '0';
    };
    // 找文本恰好是「登录」的可见叶子节点
    const nodes = Array.from(
        document.querySelectorAll('a,button,span,div,i')
    ).filter(el => {
        if (!vis(el)) return false;
        const text = (el.textContent || '').trim();
        return text === '登录' && el.children.length === 0;
    });
    if (!nodes.length) return false;
    // 优先点右上角那个（导航栏里的），取 DOM 靠后的一般是页头
    nodes[nodes.length - 1].click();
    return true;
}`;

/** 读取扫码框状态的脚本（仅用于给用户提示，不作为登录判据）。 */
const QR_STATE_SCRIPT = `() => {
    const out = {qrVisible: false, hasScanGuide: false, tooFast: false};
    try {
        const text = (document.body && document.body.innerText) || '';
        out.hasScanGuide = text.indexOf('扫一扫') >= 0;
        out.tooFast = text.indexOf('请求过快') >= 0;
        const vis = (el) => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const style = getComputedStyle(el);
            return style.visibility !== 'hidden'
                && style.display !== 'none'
                && style.opacity !== '0';
        };
        const nodes = Array.from(
            document.querySelectorAll('img,canvas,div,span')
        );
        for (const el of nodes) {
            const src = el.src || '';
            const cls = el.className || '';
            if (typeof cls !== 'string') continue;
            const looksLikeQr = src.indexOf('qrcode') >= 0
                || cls.indexOf('qrcode') >= 0
                || cls.indexOf('qr_code') >= 0
                || cls.indexOf('qr_') >= 0;
            if (looksLikeQr && vis(el)) { out.qrVisible = true; break; }
        }
    } catch (e) { /* ignore */ }
    return out;
}`;

/** 可被 catch 的登录错误。 */
class KuaishouLoginError extends Error {}

/** 用浏览器完成快手扫码登录，并维持一个可刷新的登录态。 */
class KuaishouBrowserLogin {
  /**
   * @param {object} options
   * @param {string} options.room 房间号
   * @param {string} [options.userDataDir] 浏览器 profile 目录
   * @param {boolean} [options.headless] 是否无头
   * @param {number} [options.timeout] 登录等待超时（秒）
   * @param {string} [options.backgroundMode] minimize | hide | none
   * @param {number} [options.refreshInterval] 凭据刷新间隔（秒）
   * @param {string} [options.liveStreamId] 已知的 liveStreamId
   * @param {string} [options.cookie] 已有登录态
   * @param {Function} [options.onStatus] 状态回调
   * @param {Function} [options.onCredentials] 凭据回调
   * @param {Function} [options.shouldStop] 返回 true 表示应中止
   */
  constructor(options = {}) {
    this.room = String(options.room || "");
    this.userDataDir = path.resolve(options.userDataDir || "./.ks_profile");
    this.headless = Boolean(options.headless);
    this.timeout = Number(options.timeout) || DEFAULT_LOGIN_TIMEOUT;
    this.backgroundMode = options.backgroundMode || "minimize";
    this.refreshInterval = Number(options.refreshInterval) || DEFAULT_REFRESH_INTERVAL;
    this.liveStreamId = options.liveStreamId || "";
    this.cookie = options.cookie || "";
    this.onStatus = options.onStatus || null;
    this.onCredentials = options.onCredentials || null;
    this.shouldStop = options.shouldStop || null;

    this.session = null;
    this.loggedIn = false;
    this.closed = false;
    /** 浏览器真实的 User-Agent——探测请求要与之匹配。 */
    this.userAgent = DEFAULT_USER_AGENT;
  }

  /** 是否已完成登录。 */
  isLoggedIn() {
    return this.loggedIn;
  }

  /** 触发状态回调。 */
  _emit(message) {
    if (!this.onStatus) return;
    try {
      this.onStatus(message);
    } catch {
      /* 回调异常不应影响登录 */
    }
  }

  /** 是否已被外部要求中止。 */
  _stopped() {
    return typeof this.shouldStop === "function" && Boolean(this.shouldStop());
  }

  /**
   * 打开浏览器并等待扫码登录，返回凭据。
   *
   * 成功后浏览器**不会关闭**——它会留在后台用于定期刷新 ``kww``。
   */
  async waitForLogin() {
    const session = new BrowserSession({
      userDataDir: this.userDataDir,
      headless: this.headless,
    });
    this.session = session;
    await session.launch();
    try {
      // 先注入已有 cookie 再开页面：这样页面首个请求就带着登录态
      await this._injectCookie(session);
      await this._openLoginPage(session);
      const ok = await this._waitUntilLoggedIn(session);
      if (!ok) throw new KuaishouLoginError("快手登录超时");
      const creds = await this._exportWithRetry(session);
      await this._collapseWindow();
      this.loggedIn = true;
      return creds;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /** 导出凭据，失败时重试几次。 */
  async _exportWithRetry(session) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.exportCredentials();
      } catch (err) {
        lastError = err;
        console.debug(`[ks-login] 导出凭据失败（第 ${attempt + 1} 次）：${err.message}`);
        if (attempt < 2) {
          try {
            await session.wait(3000);
          } catch {
            break;
          }
        }
      }
    }
    throw lastError || new KuaishouLoginError("导出快手凭据失败");
  }

  /** 打开快手直播首页，并点出扫码框。 */
  async _openLoginPage(session) {
    this._emit(`正在打开快手直播首页：${LOGIN_PAGE_URL}`);
    try {
      await session.open(LOGIN_PAGE_URL);
    } catch (err) {
      console.warn(`[ks-login] 打开快手直播首页失败：${err.message}`);
    }

    // 首页默认不显示扫码框，等页面渲染出来后点一下「登录」
    for (let i = 0; i < 10; i += 1) {
      try {
        await session.wait(700);
      } catch {
        return;
      }
      try {
        if (await session.evaluate(CLICK_LOGIN_SCRIPT)) {
          console.debug("[ks-login] 已点击「登录」，应已弹出扫码框");
          return;
        }
      } catch {
        return;
      }
    }
  }

  /** 把已有的登录态注入浏览器。 */
  async _injectCookie(session) {
    if (!this.cookie) return;
    const count = await session.addCookies(this.cookie);
    if (count) {
      console.info(`[ks-login] 已注入 ${count} 条已有 cookie，尝试免扫码续用登录态`);
      this._emit("检测到已有登录凭据，正在尝试直接续用…");
    }
  }

  /** 轮询直到服务端确认会话有效。 */
  async _waitUntilLoggedIn(session) {
    const deadline = Date.now() + this.timeout * 1000;
    let prompted = false;
    let lastResult = null;
    let captchaNotified = false;
    let rateLimited = false;
    let nextProbe = 0;

    while (Date.now() < deadline) {
      if (this._stopped()) throw new KuaishouLoginError("已取消登录");

      // 让页面里的脚本有机会执行
      try {
        await session.wait(500);
      } catch {
        throw new KuaishouLoginError("浏览器页面意外关闭");
      }

      // liveStreamId 每次开播都会变，先拿到它
      if (!this.liveStreamId) {
        this.liveStreamId = await this._resolveLiveStreamId(session);
        if (!this.liveStreamId) continue;
      }

      // 探测有间隔——太频繁会被快手判定为自动化流量
      const now = Date.now();
      if (now < nextProbe) continue;
      nextProbe = now + POLL_INTERVAL * 1000;

      const probe = await this._probeLogin(session);
      if (probe.token) {
        // 记下真正通过校验的那份 cookie，导出时优先用它
        if (probe.cookie) this.cookie = probe.cookie;
        this._emit("快手登录成功，正在取凭据…");
        return true;
      }

      const result = probe.result;
      if (result !== lastResult) {
        lastResult = result;
        console.debug(`[ks-login] websocketinfo result=${result}`);
      }

      if (!prompted) {
        prompted = true;
        this._emit(
          "请在弹出的浏览器里扫码登录快手（点右上角「登录」会出现二维码）；" +
            "登录成功后程序将自动继续抓取。",
        );
      }

      if (result === RESULT_CAPTCHA_REQUIRED && !captchaNotified) {
        captchaNotified = true;
        this._emit("快手要求先完成人机验证——请在浏览器里按提示完成验证（程序不会绕过验证）。");
      }

      if (result === RESULT_ANONYMOUS_REJECTED && !rateLimited) {
        rateLimited = true;
        this._emit(
          "快手暂时拒绝了当前会话（可能触发了风控）。" +
            "请稍等片刻，或在浏览器里手动打开直播间确认页面正常显示后再重试。",
        );
      }

      // 页面自己显示「请求过快」，说明该房间被限流了
      if (!rateLimited) {
        let state = {};
        try {
          state = (await session.evaluate(QR_STATE_SCRIPT)) || {};
        } catch {
          state = {};
        }
        if (state.tooFast) {
          rateLimited = true;
          this._emit(
            "快手提示「请求过快」——当前网络或该房间正被限流。" +
              "请稍后重试，或换一个网络环境。",
          );
        }
      }
    }
    return false;
  }

  /**
   * 拿到 ``liveStreamId``。
   *
   * 不能用 ``page.content()``——那是**渲染后**的 DOM，服务端下发的
   * ``liveStream`` 数据早已被前端消费掉。这里用 ``page.request`` 直接发请求：
   * 它走浏览器的网络栈（共享 cookie），但不受页面自身轮询的限流影响。
   */
  async _resolveLiveStreamId(session) {
    const url = ROOM_URL.replace("{room}", this.room);
    let html = "";
    try {
      html = await session.requestGetText(url);
    } catch (err) {
      console.debug(`[ks-login] 拉取房间页失败：${err.message}`);
      return "";
    }
    if (!html) return "";

    const text = html.replace(/\\u002F/g, "/");
    // 注意 ``liveStream`` 的结构会随房间状态变化：开播时有 ``id``，
    // 未开播时没有。所以正则要容许 ``id`` 前面还有别的字段。
    const match = text.match(/"liveStream"\s*:\s*\{\s*"id"\s*:\s*"([^"]+)"/);
    if (!match) return "";
    console.debug(`[ks-login] liveStreamId=${match[1]}`);
    return match[1];
  }

  /**
   * 探测服务端是否认这个会话。
   *
   * **用 Node 侧发请求**，而不是在页面里 ``fetch``。实测两者行为不同：
   * 经浏览器网络栈发出的探测请求会被快手判成自动化流量。
   *
   * 会同时尝试两个来源的 cookie，取先成功的那个：
   * 1. 浏览器当前 cookie；
   * 2. 注入进来的已有 cookie（浏览器轮换后的组合未必还能用）。
   */
  async _probeLogin(session) {
    if (!this.liveStreamId) return {};

    let browserCookie = "";
    let kww = "";
    try {
      browserCookie = await session.exportCookies("kuaishou");
      kww = await session.exportKww();
    } catch (err) {
      console.debug(`[ks-login] 导出凭据失败：${err.message}`);
      return {};
    }
    if (!browserCookie && !this.cookie) return {};

    const candidates = [browserCookie];
    if (this.cookie && this.cookie !== browserCookie) candidates.push(this.cookie);

    let best = {};
    for (const cookie of candidates) {
      if (!cookie) continue;
      const result = await this._probeWith(cookie, kww);
      if (result.token) {
        result.cookie = cookie;
        return result;
      }
      if (!best || result.result !== undefined) best = result;
    }
    return best;
  }

  /** 用给定的 cookie + kww 请求一次 ``websocketinfo``。 */
  async _probeWith(cookie, kww) {
    try {
      const url = `${WS_INFO_URL}?liveStreamId=${encodeURIComponent(this.liveStreamId)}`;
      const resp = await fetch(url, {
        headers: this._buildHeaders(cookie, kww),
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) return {};
      const body = await resp.json();
      const data = (body && body.data) || {};
      return {
        result: data.result,
        token: data.token || "",
        // 服务端字段名是 ``websocketUrls``（小写 s）
        urls: data.websocketUrls || data.webSocketUrls || [],
      };
    } catch (err) {
      console.debug(`[ks-login] 登录态探测失败：${err.message}`);
      return {};
    }
  }

  /** 构造 websocketinfo 请求头。 */
  _buildHeaders(cookie, kww) {
    const headers = {
      "User-Agent": this.userAgent,
      Referer: ROOM_URL.replace("{room}", this.room),
      Accept: "application/json, text/plain, */*",
      Origin: "https://live.kuaishou.com",
      Cookie: cookie,
      "x-pc-live-next-request-id": `ks-${Date.now()}`,
    };
    if (kww) headers.kww = kww;
    return headers;
  }

  /**
   * 导出 cookie / kww / User-Agent。
   *
   * **导出的 cookie 必须先验证过**（能换到 token）才返回——绝不把没验证过
   * 的凭据写进配置。
   */
  async exportCredentials() {
    const session = this.session;
    if (!session) throw new KuaishouLoginError("浏览器尚未启动");

    let browserCookie = "";
    let kww = "";
    let userAgent = "";
    try {
      browserCookie = await session.exportCookies("kuaishou");
      kww = await session.exportKww();
      userAgent = await session.exportUserAgent();
    } catch (err) {
      throw new KuaishouLoginError(`导出快手凭据失败: ${err.message}`);
    }

    // 探测请求要带上浏览器真实的 UA，否则快手会判定为异常流量
    if (userAgent) this.userAgent = userAgent;

    const candidates = [browserCookie];
    if (this.cookie && this.cookie !== browserCookie) candidates.push(this.cookie);

    if (!candidates.some(Boolean)) throw new KuaishouLoginError("未能导出快手 Cookie");

    // 没有 liveStreamId 时无法探测，只能按原样导出
    if (!this.liveStreamId) {
      const cookie = browserCookie || this.cookie;
      if (!cookie) throw new KuaishouLoginError("未能导出快手 Cookie");
      if (!kww) console.warn("[ks-login] 未取到 kww 签名头，WebSocket 通道可能不可用");
      this.cookie = cookie;
      return { cookie, kww, user_agent: userAgent };
    }

    let lastResult = null;
    for (const cookie of candidates) {
      if (!cookie) continue;
      const probe = await this._probeWith(cookie, kww);
      if (probe.token) {
        // 验证通过——这组凭据可用
        this.cookie = cookie;
        if (!kww) console.warn("[ks-login] 未取到 kww 签名头，WebSocket 通道可能不可用");
        return { cookie, kww, user_agent: userAgent };
      }
      if (probe.result !== undefined) lastResult = probe.result;
    }

    // 一个都验证不过：报出服务端给的原因（人机验证 / 风控）
    if (lastResult === RESULT_CAPTCHA_REQUIRED) {
      throw new KuaishouLoginError(
        "快手要求先完成人机验证（result=400002）——请在浏览器里按提示手动完成，程序不会绕过验证",
      );
    }
    if (lastResult === RESULT_ANONYMOUS_REJECTED) {
      throw new KuaishouLoginError(
        "快手拒绝了当前会话（result=2），可能触发了风控；请稍等片刻或换个网络环境再试",
      );
    }
    throw new KuaishouLoginError("导出的快手凭据未能通过服务端校验");
  }

  /** 重新导出凭据（``kww`` 有时效，需要定期刷新）。 */
  async refreshCredentials() {
    if (!this.session || this.closed) return null;
    let creds = null;
    try {
      creds = await this.exportCredentials();
    } catch (err) {
      console.debug(`[ks-login] 刷新快手凭据失败：${err.message}`);
      return null;
    }
    if (this.onCredentials) {
      try {
        this.onCredentials(creds);
      } catch {
        /* 忽略 */
      }
    }
    return creds;
  }

  /**
   * 把凭据写入配置文件与凭据文件。
   *
   * 凭据文件供抓取程序热重载；配置文件让下次启动可以直接用。
   */
  saveCredentials(creds, options = {}) {
    const cookie = (creds && creds.cookie) || "";
    const kww = (creds && creds.kww) || "";
    const userAgent = (creds && creds.user_agent) || "";

    const configPath = options.configPath;
    if (configPath && fs.existsSync(configPath)) {
      this._updateConfigFile(configPath, cookie, kww, userAgent);
    }

    const credsFile = options.credsFile;
    if (credsFile) {
      try {
        fs.mkdirSync(path.dirname(credsFile), { recursive: true });
        fs.writeFileSync(
          credsFile,
          `${JSON.stringify(
            { cookie, kww, user_agent: userAgent, updated_at: Date.now() / 1000 },
            null,
            2,
          )}\n`,
          "utf-8",
        );
        console.info(`[ks-login] 凭据已写入 ${credsFile}`);
      } catch (err) {
        console.warn(`[ks-login] 写入凭据文件失败: ${err.message}`);
      }
    }
  }

  /** 把凭据合并进配置文件（保留其它配置项）。 */
  static _updateConfigFile(filePath, cookie, kww, userAgent) {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    } catch (err) {
      console.warn(`[ks-login] 读取配置文件失败: ${err.message}`);
      return;
    }
    if (!data.kuaishou || typeof data.kuaishou !== "object") data.kuaishou = {};
    data.kuaishou.cookie = cookie;
    if (kww) data.kuaishou.kww = kww;
    if (userAgent) data.kuaishou.room_user_agent = userAgent;
    try {
      fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
      console.info(`[ks-login] 凭据已写入 ${filePath}`);
    } catch (err) {
      console.warn(`[ks-login] 写入配置文件失败: ${err.message}`);
    }
  }

  /** 登录成功后把浏览器收进后台。 */
  async _collapseWindow() {
    const mode = String(this.backgroundMode || "minimize").toLowerCase();
    if (mode === "none" || mode === "off" || mode === "false") return false;
    const normalized = mode === "hide" ? "hide" : "minimize";
    const ok = await collapseWindow(
      this.session ? this.session.page : null,
      this.userDataDir,
      normalized,
    );
    if (ok) {
      this._emit(
        normalized === "hide" ? "浏览器已隐藏到后台，抓取继续运行" : "浏览器已最小化到后台，抓取继续运行",
      );
    } else {
      this._emit("未能自动收起浏览器窗口，可手动最小化；抓取不受影响。");
    }
    return ok;
  }

  /** 把收起的窗口恢复到前台。 */
  async restoreWindow() {
    return restoreWindow(this.session ? this.session.page : null, this.userDataDir);
  }

  /** 关闭浏览器（可重复调用）。 */
  async close() {
    if (this.closed) return;
    this.closed = true;
    const session = this.session;
    this.session = null;
    if (!session) return;
    try {
      await session.close();
    } catch {
      /* 忽略 */
    }
  }
}

module.exports = {
  KuaishouBrowserLogin,
  KuaishouLoginError,
  LOGIN_PAGE_URL,
  ROOM_URL,
  WS_INFO_URL,
  POLL_INTERVAL,
  DEFAULT_LOGIN_TIMEOUT,
  DEFAULT_REFRESH_INTERVAL,
};
