"use strict";

/**
 * 平台注册表。
 *
 * 每个平台模块导出一个抓取器类，构造签名统一为::
 *
 *     new Fetcher({ room, config, onEvent })
 *
 * 抓取器的 ``start()`` 返回一个 Promise，在停止（或抛错）时结束。
 */

/** 平台元信息：中文名、配色、抓取器模块路径。 */
const PLATFORMS = {
  douyin: {
    label: "抖音",
    color: "#fe2c55",
    module: "./douyin.js",
    /** 是否需要房间号 */
    needsRoom: true,
  },
  kuaishou: {
    label: "快手",
    color: "#ff7a00",
    module: "./kuaishou.js",
    needsRoom: true,
  },
  wechat: {
    label: "视频号",
    color: "#07c160",
    module: "./wechat.js",
    /** 视频号抓的是「当前正在直播」的频道，不需要房间号 */
    needsRoom: false,
  },
};

/**
 * 规范化平台名：既接受标识（``douyin``），也接受中文标签（``抖音``）。
 *
 * 非法值返回 null。
 */
function resolvePlatform(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PLATFORMS, key)) return key;
  // 中文标签 -> 平台标识
  for (const [name, meta] of Object.entries(PLATFORMS)) {
    if (meta.label === raw) return name;
  }
  return null;
}

/**
 * 创建抓取器实例。
 *
 * @param {string} platform 平台标识
 * @param {{room?: string, config: object, onEvent: Function}} options
 * @returns {object} 抓取器实例
 */
function createFetcher(platform, options = {}) {
  const key = resolvePlatform(platform);
  if (!key) throw new Error(`未知平台：${platform}`);
  // 延迟 require：没启用的平台不会加载其依赖（如 playwright）
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const mod = require(PLATFORMS[key].module);
  const Fetcher = mod.Fetcher || mod.default;
  if (!Fetcher) throw new Error(`平台 ${key} 未导出抓取器`);
  return new Fetcher({
    room: options.room || "",
    config: options.config || {},
    onEvent: options.onEvent || (() => {}),
  });
}

module.exports = { PLATFORMS, resolvePlatform, createFetcher };
