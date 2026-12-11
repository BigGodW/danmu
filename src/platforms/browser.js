"use strict";

/**
 * 浏览器会话封装（Playwright）。
 *
 * 抖音、快手、视频号都需要登录态，而登录态只能从真实浏览器里取：
 * - 快手需要 cookie（含 kwfv1 / kwssectoken）与 ``window.kwpsec.getData()``
 *   生成的 ``kww`` 风控签名头；
 * - 视频号需要扫码登录后的会话（登录态存在浏览器 profile 里）。
 *
 * 本模块负责：
 * 1. 用持久化 profile 拉起 Chromium；
 * 2. 注入 / 导出 cookie、kww、User-Agent；
 * 3. 登录成功后把窗口收进后台，抓取继续在后台跑。
 */

const path = require("path");

/** 默认的浏览器用户目录（存放登录态）。 */
const DEFAULT_USER_DATA_DIR = "./.chrome_profile";

/**
 * 启动浏览器时附加的参数。
 *
 * 后台化后 Chromium 会降频页面 / 冻结定时器，长轮询会被拖慢，
 * 这几项用于关闭后台节流。
 */
const CHROMIUM_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

/**
 * 启动**系统浏览器**（Edge / Chrome）时额外加的参数。
 *
 * **为什么必须加**：系统浏览器默认是「单实例」运行的——已在运行时，
 * 再启动一个带不同 ``--user-data-dir`` 的实例时，它不会创建新实例，
 * 而是**把请求转交给已有实例**然后自己立刻退出。后果是：
 *
 * - 指定的 profile 目录压根没被用上（登录态在那个目录里，等于没用）；
 * - Playwright 连上的其实是用户日常使用那个浏览器，登录态不对；
 * - 进程转瞬即逝，后续按 ``--user-data-dir`` 找窗口也找不到。
 *
 * 表现为「打包版怎么都拿不到登录凭据，源码版却正常」——
 * 因为源码环境里有 Playwright 自带的 Chromium（进程名 ``chrome.exe``），
 * 不存在单实例转交；而打包版回退到系统 Edge 时才踩到。
 *
 * ``--user-data-dir`` 让每个实例绑定自己的 profile 目录。
 */
const SYSTEM_BROWSER_ARGS = [
  "--no-first-run",
  "--no-default-browser-check",
];

/**
 * 把 Playwright 的启动异常精简成一句可行动的原因。
 *
 * Playwright 抛出的 message 里塞了整段浏览器启动日志（几十行），
 * 直接展示给用户毫无意义。这里只保留能指导下一步操作的信息。
 *
 * @param {string} raw 原始异常文本
 * @param {string} userDataDir 浏览器 profile 目录
 * @returns {string} 精简后的原因
 */
function summarizeBrowserError(raw, userDataDir) {
  const text = String(raw || "");

  // profile 被占用：另一个 Chromium 正在用同一个目录
  if (/has been closed|Target page, context or browser has been closed/i.test(text)) {
    return (
      `浏览器 profile 被占用或启动后立即退出（目录：${userDataDir}）。` +
      "请先关掉占用该目录的浏览器窗口（可用任务管理器结束 chrome.exe），再重试。"
    );
  }
  // 已有进程锁住 profile
  if (/ProcessSingleton|lock|SingletonLock/i.test(text)) {
    return (
      `浏览器 profile 被另一个进程锁定（目录：${userDataDir}）。` +
      "请先关闭正在使用该 profile 的浏览器，再重试。"
    );
  }
  // 没装浏览器
  if (/Executable doesn't exist|browserType.launch/i.test(text)) {
    return "未找到 Chromium 浏览器，请先执行 npx playwright install chromium。";
  }

  // 兜底：只取第一行（Playwright 的第一行通常就是核心原因）
  const firstLine = text.split("\n").find((line) => line.trim().length > 0) || "未知原因";
  return firstLine.trim().slice(0, 200);
}

/**
 * 查找可用的浏览器。
 *
 * **为什么要回退到系统浏览器**：Playwright 自带的 Chromium 有 700+ MB，
 * 打包进安装包会让 app 体积爆掉，而且每次升级都要重新下载。
 * 实际上 Windows 10/11 都自带 Edge，用 ``channel`` 让 Playwright 直接驱动
 * 系统浏览器即可，**无需任何额外安装**。
 *
 * 尝试顺序：
 * 1. Playwright 自带 Chromium（用户执行过 ``npx playwright install chromium``）；
 * 2. 系统 **Edge**（Windows 自带，命中率最高）；
 * 3. 系统 Chrome。
 *
 * 返回的 channel 会依次尝试直到某个能真正启动——本机实测
 * Edge 可用而 Chrome 未安装，所以顺序不能反。
 *
 * @returns {string[]} 候选 channel 列表，空数组表示用 Playwright 默认行为
 */
function resolveBrowserChannels() {
  const fs = require("fs");
  const path = require("path");

  // 1. Playwright 自带 Chromium 是否已安装
  const browsersRoot =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    path.join(process.env.LOCALAPPDATA || "", "ms-playwright");
  try {
    if (fs.existsSync(browsersRoot)) {
      const dirs = fs
        .readdirSync(browsersRoot)
        .filter((name) => name.startsWith("chromium-"));
      if (dirs.length) return []; // 自带的可用，直接用默认行为
    }
  } catch {
    /* 忽略 */
  }

  // 2 / 3. 系统浏览器——Edge 优先（Windows 自带），Chrome 次之
  return ["msedge", "chrome"];
}

/**
 * 启动浏览器的公共选项。
 *
 * @param {boolean} headless 是否无头
 * @param {object} viewport 视口
 * @param {string} [channel] 指定浏览器 channel，缺省时自动选择
 * @returns {object} Playwright 启动选项
 */
function buildLaunchOptions(headless, viewport, channel) {
  const options = {
    headless,
    viewport,
    args: [...CHROMIUM_ARGS],
  };
  const picked = channel || resolveBrowserChannels()[0];
  if (picked) {
    options.channel = picked;
    // 系统浏览器要额外的隔离参数，否则会被已有实例「转交」掉
    options.args.push(...SYSTEM_BROWSER_ARGS);
  }
  return options;
}

/** 带登录态的浏览器会话。 */
class BrowserSession {
  /**
   * @param {{userDataDir?: string, headless?: boolean, viewport?: object}} options
   */
  constructor(options = {}) {
    this.userDataDir = path.resolve(options.userDataDir || DEFAULT_USER_DATA_DIR);
    this.headless = Boolean(options.headless);
    this.viewport = options.viewport || { width: 1440, height: 900 };
    this.browser = null;
    this.context = null;
    this.page = null;
    this.closed = false;
  }

  /** 启动浏览器。 */
  async launch() {
    if (this.context) return this;
    // 延迟 require：没用到浏览器的场景不必加载 playwright
    // eslint-disable-next-line global-require
    const { chromium } = require("playwright");

    // 候选顺序：Playwright 自带 Chromium（默认）→ 系统 Edge → 系统 Chrome
    const candidates = resolveBrowserChannels();
    const attempts = candidates.length ? candidates : [null];
    let lastError = null;

    for (const channel of attempts) {
      try {
        this.browser = await chromium.launchPersistentContext(
          this.userDataDir,
          buildLaunchOptions(this.headless, this.viewport, channel),
        );
        this.context = this.browser;
        this.page = this.browser.pages()[0] || (await this.browser.newPage());
        if (channel) {
          console.info(`[browser] 使用系统浏览器启动：${channel}`);
        }
        return this;
      } catch (err) {
        lastError = err;
        const raw = String((err && err.message) || err);
        console.error(`[browser] 启动失败（channel=${channel || "默认"}）：${raw}`);
      }
    }

    // 全部候选都失败：把可行动的原因抛给用户
    const raw = String((lastError && lastError.message) || lastError);
    throw new Error(`启动浏览器失败：${summarizeBrowserError(raw, this.userDataDir)}`);
  }

  /** 关闭浏览器（可重复调用）。 */
  async close() {
    if (this.closed) return;
    this.closed = true;
    const context = this.context;
    this.page = null;
    this.context = null;
    if (context) {
      try {
        await context.close();
      } catch {
        /* 关闭失败可忽略 */
      }
    }
    this.browser = null;
  }

  /** 打开页面。 */
  async open(url, waitUntil = "domcontentloaded") {
    await this.page.goto(url, { waitUntil });
  }

  /** 等待一段时间（同时推进浏览器事件循环）。 */
  wait(ms) {
    return this.page.waitForTimeout(ms);
  }

  /** 在页面里执行 JS。 */
  async evaluate(script, arg) {
    if (arg === undefined) return this.page.evaluate(script);
    return this.page.evaluate(script, arg);
  }

  /**
   * 用浏览器网络栈发一次 GET 请求（共享 cookie，但不受页面自身轮询限流影响）。
   *
   * @param {string} url 地址
   * @returns {Promise<string>} 响应文本
   */
  async requestGetText(url) {
    const response = await this.page.request.get(url);
    return response.text();
  }

  /**
   * 把 ``Cookie`` 头字符串注入浏览器会话，返回注入的条数。
   *
   * 用于**复用已有的登录态**：``kww`` 必须由页面现场生成，而页面又
   * 必须是登录态才能生成有效的 ``kww``。
   */
  async addCookies(cookie, domain = ".kuaishou.com", cookiePath = "/") {
    if (!cookie) return 0;
    const cookies = [];
    for (const part of String(cookie).split(";")) {
      const trimmed = part.trim();
      if (!trimmed || !trimmed.includes("=")) continue;
      const index = trimmed.indexOf("=");
      const name = trimmed.slice(0, index).trim();
      const value = trimmed.slice(index + 1).trim();
      if (!name) continue;
      cookies.push({ name, value, domain, path: cookiePath });
    }
    if (!cookies.length) return 0;
    try {
      await this.context.addCookies(cookies);
      return cookies.length;
    } catch (err) {
      console.debug(`[browser] 注入 cookie 失败：${err.message}`);
      return 0;
    }
  }

  /**
   * 导出 Cookie 字符串。
   *
   * **优先用** ``context.cookies()``（CDP 层面），而不是 ``document.cookie``：
   * 后者看不到 HttpOnly 的 Cookie，而快手登录态的关键标识
   * （``userId`` / ``didv``）恰恰是 HttpOnly 的——只导 ``document.cookie``
   * 会丢掉它们，拿到的凭据换不到 token。
   *
   * @param {string} domainFilter 域名过滤，空字符串表示全部
   */
  async exportCookies(domainFilter = "") {
    const parts = [];
    try {
      for (const cookie of await this.context.cookies()) {
        const domain = cookie.domain || "";
        if (domainFilter && !domain.includes(domainFilter)) continue;
        if (!cookie.name || cookie.value === undefined || cookie.value === null) continue;
        parts.push(`${cookie.name}=${cookie.value}`);
      }
    } catch (err) {
      console.debug(`[browser] 读取 context cookie 失败：${err.message}`);
    }

    if (!parts.length) {
      // 兜底：至少把 JS 可见的 Cookie 拿回来
      try {
        const raw = (await this.page.evaluate(() => document.cookie)) || "";
        return String(raw).trim();
      } catch {
        return "";
      }
    }
    return parts.join("; ");
  }

  /**
   * 导出快手的风控签名头 ``kww``。
   *
   * 该值由页面里的 ``window.kwpsec.getData()`` 生成，是快手 WebSocket
   * 通道的必需请求头，且**时效较短**，过期需重新登录。
   */
  async exportKww() {
    // 必须传函数：实测 page.evaluate('() => {...}') 这种字符串形式
    // 在本项目环境下返回 undefined，导致 kww 永远为空、websocketinfo 恒 result=2。
    try {
      return (
        (await this.page.evaluate(() => {
          try {
            const sec = window.kwpsec;
            if (!sec || typeof sec.getData !== "function") return "";
            return sec.getData() || "";
          } catch (e) {
            return "";
          }
        })) || ""
      );
    } catch (err) {
      console.debug(`[browser] 读取 kww 失败：${err.message}`);
      return "";
    }
  }

  /** 导出浏览器的 User-Agent。 */
  async exportUserAgent() {
    try {
      return (await this.page.evaluate(() => navigator.userAgent)) || "";
    } catch {
      return "";
    }
  }

  /** 导出快手所需的凭据：cookie / kww / user_agent。 */
  async exportKuaishouCredentials() {
    return {
      cookie: await this.exportCookies("kuaishou"),
      kww: await this.exportKww(),
      user_agent: await this.exportUserAgent(),
    };
  }
}

module.exports = {
  BrowserSession,
  CHROMIUM_ARGS,
  DEFAULT_USER_DATA_DIR,
  summarizeBrowserError,
  resolveBrowserChannels,
  buildLaunchOptions,
};
