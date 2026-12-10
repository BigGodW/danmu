"use strict";

/**
 * 配置加载。
 *
 * 配置文件为 JSON，结构示例见 ``config.example.json``::
 *
 *     {
 *       "douyin":   {"cookie": "ttwid=...; msToken=..."},
 *       "kuaishou": {"cookie": "did=web_xxx"},
 *       "wechat":   {"user_data_dir": "./.chrome_profile", "headless": false}
 *     }
 */

const fs = require("fs");
const path = require("path");

/** 轻量配置容器，支持 ``config.get("douyin.cookie")`` 形式的点分访问。 */
class Config {
  constructor(data = null) {
    this.data = data && typeof data === "object" ? data : {};
    /** 配置文件路径（由 {@link load} 记录），用于把新凭据写回磁盘。 */
    this.path = null;
  }

  /**
   * 从 JSON 文件加载配置；文件不存在或损坏时返回空配置。
   *
   * @param {string} filePath 配置文件路径
   * @param {{fallback?: object}} [options] 读取失败时使用的兜底数据
   */
  static load(filePath, options = {}) {
    const config = new Config({});
    config.path = filePath;
    if (!filePath || !fs.existsSync(filePath)) {
      config.data = { ...(options.fallback || {}) };
      return config;
    }
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      config.data = parsed && typeof parsed === "object" ? parsed : {};
    } catch (err) {
      console.warn(`[config] 读取 ${filePath} 失败，使用空配置：${err.message}`);
      config.data = { ...(options.fallback || {}) };
    }
    return config;
  }

  /** 保存配置；``filePath`` 为空时用 {@link Config#path}。 */
  save(filePath) {
    const target = filePath || this.path;
    if (!target) throw new Error("没有可用的配置文件路径");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(this.data, null, 2)}\n`, "utf-8");
    this.path = target;
    return target;
  }

  /** 按点分路径读取配置项，如 ``get("douyin.cookie")``。 */
  get(dottedPath, defaultValue = null) {
    let node = this.data;
    for (const part of String(dottedPath).split(".")) {
      if (!node || typeof node !== "object" || !(part in node)) return defaultValue;
      node = node[part];
    }
    return node === undefined ? defaultValue : node;
  }

  /** 读取某个平台配置节。 */
  section(name) {
    const value = this.get(name, {});
    return value && typeof value === "object" ? value : {};
  }

  /** 按点分路径写入配置项。 */
  set(dottedPath, value) {
    const parts = String(dottedPath).split(".");
    let node = this.data;
    for (const part of parts.slice(0, -1)) {
      if (!node[part] || typeof node[part] !== "object") node[part] = {};
      node = node[part];
    }
    node[parts[parts.length - 1]] = value;
    return value;
  }

  /** 深合并补丁（对象递归合并，其它类型直接覆盖）。 */
  merge(patch) {
    if (!patch || typeof patch !== "object") return this.data;
    for (const [key, value] of Object.entries(patch)) {
      const current = this.data[key];
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        current &&
        typeof current === "object" &&
        !Array.isArray(current)
      ) {
        this.data[key] = { ...current, ...value };
      } else {
        this.data[key] = value;
      }
    }
    return this.data;
  }
}

module.exports = { Config };
