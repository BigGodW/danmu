"use strict";

/**
 * 抖音请求签名工具。
 *
 * 移植自参考项目 ``DouyinLiveWebFetcher``（AGPL-3.0）：
 *
 * - {@link generateMsToken}  —— 伪造请求头里的 ``msToken``；
 * - {@link generateSignature} —— 计算 websocket 连接所需的 ``signature``；
 * - {@link generateABogus}   —— 计算直播间状态接口所需的 ``a_bogus``。
 *
 * Python 版用 mini_racer / execjs 执行混淆脚本，Node 版直接用内置 ``vm``
 * 模块跑——不需要任何额外依赖。
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

/** 参与 signature 计算的 wss 参数（顺序固定）。 */
const SIGNATURE_PARAMS = [
  "live_id",
  "aid",
  "version_code",
  "webcast_sdk_version",
  "room_id",
  "sub_room_id",
  "sub_channel_id",
  "did_rule",
  "user_unique_id",
  "device_platform",
  "device_type",
  "ac",
  "identity",
];

const JS_DIR = path.join(__dirname, "js");

/** 按脚本路径缓存 JS 执行上下文，避免重复解析上百 KB 的脚本。 */
const runners = new Map();

/**
 * 执行一个 JS 脚本文件，并调用其中的函数。
 *
 * 脚本本身会声明 ``document`` / ``window`` / ``navigator`` 等全局对象，
 * 因此这里只提供一个干净的沙箱上下文即可。
 */
class JsRunner {
  constructor(scriptPath) {
    this.scriptPath = path.resolve(scriptPath);
    this.script = fs.readFileSync(this.scriptPath, "utf-8");
    this.context = null;
  }

  /** 首次使用时创建上下文并执行脚本。 */
  _ensure() {
    if (this.context) return;
    const sandbox = {};
    const context = vm.createContext(sandbox);
    // 给脚本补上最基础的浏览器全局，避免 undefined 访问
    vm.runInContext(
      "var window = globalThis; var global = globalThis;" +
        "if (typeof navigator === 'undefined') { navigator = { userAgent: '' }; }" +
        "if (typeof document === 'undefined') { document = {}; }",
      context,
    );
    vm.runInContext(this.script, context, { filename: this.scriptPath });
    this.context = context;
  }

  /**
   * 调用脚本中的 ``func``，返回其结果。
   *
   * 调用整体在沙箱内完成，保证函数里的 ``this`` 指向沙箱全局对象。
   */
  call(func, ...args) {
    this._ensure();
    const expr = `${func}.apply(null, ${JSON.stringify(args)})`;
    return vm.runInContext(expr, this.context, { filename: this.scriptPath });
  }
}

/** 按脚本路径取（并缓存）执行器。 */
function runner(scriptFile) {
  const key = path.resolve(scriptFile);
  if (!runners.has(key)) runners.set(key, new JsRunner(key));
  return runners.get(key);
}

/** 生成 ``msToken``：本质是一段随机字符串。 */
function generateMsToken(length = 182) {
  const base = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += base[Math.floor(Math.random() * base.length)];
  }
  return out;
}

/**
 * 按参考项目的算法计算 websocket 连接参数 ``signature``。
 *
 * @param {string} wss 完整的 websocket 连接地址
 * @param {string} scriptFile ``sign.js`` 路径
 * @returns {string} signature
 */
function generateSignature(wss, scriptFile) {
  const query = wss.includes("?") ? wss.slice(wss.indexOf("?") + 1) : "";
  const wssMaps = new Map();
  for (const item of query.split("&")) {
    if (!item) continue;
    const index = item.indexOf("=");
    const key = index === -1 ? item : item.slice(0, index);
    const value = index === -1 ? "" : item.slice(item.lastIndexOf("=") + 1);
    wssMaps.set(key, value);
  }
  const param = SIGNATURE_PARAMS.map((name) => `${name}=${wssMaps.get(name) || ""}`).join(",");
  const md5 = crypto.createHash("md5").update(param, "utf-8").digest("hex");
  return runner(scriptFile).call("get_sign", md5);
}

/**
 * 计算 ``a_bogus`` 参数（直播间状态接口使用）。
 *
 * @param {object} urlParams 请求参数（**顺序会影响签名**，需与 Python 版一致）
 * @param {string} scriptFile ``a_bogus.js`` 路径
 * @param {string} userAgent 请求头中的 User-Agent，需要参与签名
 * @returns {string} a_bogus
 */
function generateABogus(urlParams, scriptFile, userAgent) {
  const url = pythonUrlencode(urlParams);
  return runner(scriptFile).call("get_ab", url, userAgent);
}

/**
 * 与 Python ``urllib.parse.urlencode`` 行为一致的编码。
 *
 * 差异点：JS 的 ``URLSearchParams`` 会把 ``~`` 编成 ``%7E``，而 Python 不会；
 * 签名对参数原文敏感，因此这里自己实现一份。
 */
function pythonUrlencode(params) {
  return Object.entries(params)
    .map(([key, value]) => `${quotePlus(key)}=${quotePlus(String(value))}`)
    .join("&");
}

/** 与 Python ``urllib.parse.quote_plus`` 一致：空格转 `+`，保留 `A-Za-z0-9-_.~`。 */
function quotePlus(text) {
  return encodeURIComponent(String(text))
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}

/* ------------------------------------------------------------------ */
/* __ac_signature                                                      */
/* ------------------------------------------------------------------ */

const SIGN_HEAD = "_02B4Z6wo00f01";
const MASK32 = 0xffffffffn;

/** 计算字符串的哈希值（方法1）。 */
function calOneStr(text, originIv) {
  let k = originIv;
  for (const char of String(text)) {
    const a = BigInt(char.codePointAt(0));
    k = ((k ^ a) * 65599n) & MASK32;
  }
  return k;
}

/** 计算字符串的哈希值（方法2）。 */
function calOneStr2(text, originIv) {
  let k = originIv;
  const chars = Array.from(String(text));
  const len = BigInt(chars.length);
  for (let i = 0; i < 32; i += 1) {
    const charIndex = Number(k % len);
    k = (k * 65599n + BigInt(chars[charIndex].codePointAt(0))) & MASK32;
  }
  return k;
}

/** 计算字符串的哈希值（方法3）。 */
function calOneStr3(text, originIv) {
  let k = originIv;
  for (const char of String(text)) {
    k = (k * 65599n + BigInt(char.codePointAt(0))) & MASK32;
  }
  return k;
}

/** 将数字编码转换为字符。 */
function getOneChr(encChrCode) {
  const code = Number(encChrCode);
  if (code < 26) return String.fromCharCode(code + 65); // A-Z
  if (code < 52) return String.fromCharCode(code + 71); // a-z
  if (code < 62) return String.fromCharCode(code - 4); // 0-9
  return String.fromCharCode(code - 17); // + 和 /
}

/** 将 32 位整数编码为 4 字符字符串。 */
function encNumToStr(value) {
  let out = "";
  for (let i = 24; i >= 0; i -= 6) {
    const bits = (value >> BigInt(i)) & 63n;
    out += getOneChr(bits);
  }
  return out;
}

/**
 * 计算 x 音的 ``__ac_signature`` 参数。
 *
 * @param {string} oneSite 网站域名
 * @param {string} oneNonce 随机字符串
 * @param {string} uaN User-Agent
 * @param {number} [oneTimeStamp] 时间戳（秒）
 * @returns {string} ``__ac_signature``
 */
function getAcSignature(oneSite, oneNonce, uaN, oneTimeStamp = Math.floor(Date.now() / 1000)) {
  const stamp = BigInt(oneTimeStamp);

  // 步骤1: 计算 a
  const a = calOneStr(oneSite, calOneStr(stamp.toString(), 0n)) % 65521n;

  // 步骤2: 计算 b —— "10000000110000" + 32 位二进制
  const binStr = (stamp ^ (a * 65521n)).toString(2).padStart(32, "0");
  const b = BigInt(`0b10000000110000${binStr}`);
  const bStr = b.toString();

  // 步骤3: 计算 c
  const c = calOneStr(bStr, 0n);

  // 步骤4: 计算 d, e, f, g, h, i
  const d = encNumToStr(b >> 2n);
  const e = (b / 4294967296n) & MASK32;
  const f = encNumToStr((b << 28n) | ((e >> 4n) & MASK32));
  const g = 582085784n ^ b;
  const h = encNumToStr((e << 26n) | (g >> 6n));
  const i = getOneChr(g & 63n);

  // 步骤5: 计算 j, k, l, m
  const j = ((calOneStr(uaN, c) % 65521n) << 16n) | (calOneStr(oneNonce, c) % 65521n);
  const k = encNumToStr(j >> 2n);
  const l = encNumToStr((j << 28n) | ((524576n ^ b) >> 4n));
  const m = encNumToStr(a);

  // 步骤6: 组合各部分
  const n = SIGN_HEAD + d + f + h + i + k + l + m;

  // 步骤7: 计算校验位 o
  const o = calOneStr3(n, 0n).toString(16).slice(-2).padStart(2, "0");

  return n + o;
}

module.exports = {
  JsRunner,
  generateMsToken,
  generateSignature,
  generateABogus,
  getAcSignature,
  pythonUrlencode,
  SIGNATURE_PARAMS,
  JS_DIR,
};
