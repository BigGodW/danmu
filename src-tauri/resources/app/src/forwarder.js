"use strict";

/**
 * 转发：把事件推送到外部后台（如另一台弹幕聚合服务）。
 *
 * 设计要点：
 * - **不阻塞抓取**：网络请求异步排队，抓取主流程只做入队；
 * - **失败不打断**：后台连不上时静默丢弃并计数，不抛异常；
 * - **自动重连**：后台恢复后无需重启抓取程序。
 */

const { EventKind, toEventDict } = require("./events");

/** 默认转发地址。 */
const DEFAULT_FORWARD_URL = "http://127.0.0.1:8787/api/events";

/**
 * 运行状态类事件只用于本机排查（扫码登录、浏览器最小化、异常等），
 * 不是直播间内容，不应污染公开弹幕看板。
 */
const FORWARD_EXCLUDED_KINDS = new Set([
  EventKind.STATUS,
  EventKind.SYSTEM,
  EventKind.ERROR,
]);

class HttpForwarder {
  /**
   * @param {string} [url] 接收接口地址
   * @param {number} [timeout] 单次请求超时（毫秒）
   * @param {number} [queueSize] 待发送队列长度上限，超出时丢弃最旧的事件
   * @param {number} [minInterval] 两次发送之间的最小间隔（毫秒）
   * @param {boolean} [autoStart] 入队后是否自动启动发送循环（测试时可关闭）
   */
  constructor(url = DEFAULT_FORWARD_URL, options = {}) {
    this.url = String(url || "").trim();
    this.timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 3000;
    this.queueSize = Math.max(1, Number(options.queueSize) || 1000);
    this.minInterval = Math.max(0, Number(options.minInterval) || 0);
    this.autoStart = options.autoStart !== false;

    this.queue = [];
    this.running = false;
    this.stopped = false;
    this._timer = null;

    /** 统计信息，便于排查「到底有没有发出去」 */
    this.sent = 0;
    this.failed = 0;
    this.dropped = 0;
    /** 因房间被停止而丢弃的条数 */
    this.purged = 0;
    this.lastError = "";
  }

  /** 启动发送循环（重复调用无副作用）。 */
  start() {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this._tick();
  }

  /** 停止发送循环。 */
  close() {
    this.stopped = true;
    this.running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /** 接收一个事件并入队（与其它输出端签名一致）。 */
  send(event) {
    if (!this.url) return;
    if (FORWARD_EXCLUDED_KINDS.has(event.kind)) return;
    // 事件自己标记了「不转发」（如点赞总数这类统计播报）：
    // 本机看板照样能看到，但不往公开看板发，避免刷屏。
    if (event.extra && event.extra.forward_exclude === true) return;

    let payload;
    try {
      payload = toEventDict(event);
    } catch {
      return;
    }

    this.queue.push(payload);
    if (this.queue.length > this.queueSize) {
      // 队列满：丢掉最老的一条，保证新事件优先送达
      this.queue.shift();
      this.dropped += 1;
    }

    if (this.autoStart && !this.running) this.start();
  }

  /**
   * 丢弃某个房间已排队的待发事件。
   *
   * 「停止监听」后，队列里压着的该房间消息不应该再发出去——
   * 否则用户点了停止，服务器还会继续收到这个房间的弹幕。
   *
   * @param {string} platform 平台
   * @param {string} room 房间号
   * @returns {number} 丢弃条数
   */
  purgeRoom(platform, room) {
    const key = `${platform}|${room}`;
    const before = this.queue.length;
    this.queue = this.queue.filter((item) => `${item.platform}|${item.room}` !== key);
    const removed = before - this.queue.length;
    if (removed) this.purged += removed;
    return removed;
  }

  /** 队列循环：取出事件并发送，失败只计数不抛出。 */
  async _tick() {
    if (this.stopped) return;
    const payload = this.queue.shift();
    if (!payload) {
      this._timer = setTimeout(() => this._tick(), 300);
      if (this._timer.unref) this._timer.unref();
      return;
    }

    if (this.minInterval > 0) {
      const wait = this.minInterval - (Date.now() - this._lastSendAt);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }

    const ok = await this._post(payload);
    this._lastSendAt = Date.now();
    if (ok) this.sent += 1;
    else this.failed += 1;

    if (!this.stopped) {
      this._timer = setTimeout(() => this._tick(), 0);
      if (this._timer.unref) this._timer.unref();
    }
  }

  /** 发送一条事件，返回是否成功。 */
  async _post(payload) {
    const body = JSON.stringify(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const resp = await fetch(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        },
        body,
        signal: controller.signal,
      });
      if (resp.status >= 200 && resp.status < 300) return true;
      this.lastError = `HTTP ${resp.status}`;
      return false;
    } catch (err) {
      this.lastError = err.name === "AbortError" ? "请求超时" : String(err.message || err);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 返回发送统计。 */
  stats() {
    return {
      sent: this.sent,
      failed: this.failed,
      dropped: this.dropped,
      purged: this.purged,
      queued: this.queue.length,
      url: this.url,
      lastError: this.lastError,
    };
  }
}

/**
 * 根据配置构造转发器；未启用时返回 null。
 *
 * 配置节（``config.json``）::
 *
 *     "forward": {
 *       "enabled": true,
 *       "url": "http://127.0.0.1:8787/api/events",
 *       "timeout": 3,
 *       "min_interval": 0
 *     }
 */
function buildForwarder(config) {
  if (!config) return null;
  if (!config.get("forward.enabled")) return null;
  const url = String(config.get("forward.url") || DEFAULT_FORWARD_URL).trim();
  if (!url) return null;
  const timeout = Number(config.get("forward.timeout") || 3) * 1000;
  const minInterval = Number(config.get("forward.min_interval") || 0) * 1000;
  return new HttpForwarder(url, { timeout, minInterval });
}

module.exports = { HttpForwarder, buildForwarder, DEFAULT_FORWARD_URL, FORWARD_EXCLUDED_KINDS };
