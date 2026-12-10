"use strict";

/**
 * 事件存储：内存环形缓冲 + 各平台计数。
 *
 * 设计要点：
 * - 缓冲有上限，防止长时间运行把内存撑爆；
 * - 平台维度只统计「监听到的平台」，前端据此动态渲染平台标签；
 * - 计数区分「总条数」与「按类型条数」，供前端过滤后仍能显示原始量级；
 * - 另外按房间维护「实时在线人数」（来自统计类事件），平台标签显示的是
 *   在线人数而不是弹幕条数。
 */

/** 识别「人数播报」：这类消息不该在弹幕流里反复刷屏。 */
const VIEWER_NOTICE_RE = /当前观看人数|在线观众|在线人数|观看人数/;

/**
 * 从人数播报的文案里兜底解析在线人数。
 *
 * 抓取端新版会直接带上 ``online`` 字段；但旧版进程不带，
 * 这时从「当前观看人数: 22」/「25在线观众」这类文案里解析。
 */
const ONLINE_PATTERNS = [
  /当前观看人数[:：]\s*([\d.]+)\s*(万|w)?/i,
  /([\d.]+)\s*(万|w)?\s*在线观众/i,
  /在线人数[:：]\s*([\d.]+)\s*(万|w)?/i,
];

/** 把「2.5万」这类文本转成整数。 */
function parseCount(text) {
  const cleaned = String(text).replace(/[,\s]/g, "");
  const m = cleaned.match(/^([\d.]+)\s*(万|w)?$/i);
  if (!m) return 0;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return 0;
  return m[2] ? Math.round(value * 10000) : Math.round(value);
}

/** 解析事件里的在线人数，取不到返回 0。 */
function extractOnline(event) {
  if (event.online > 0) return event.online;
  const content = String(event.content || "");
  if (!VIEWER_NOTICE_RE.test(content)) return 0;
  for (const re of ONLINE_PATTERNS) {
    const m = content.match(re);
    if (m) {
      const value = parseCount(`${m[1]}${m[2] || ""}`);
      if (value > 0) return value;
    }
  }
  return 0;
}

/**
 * 从一批事件里提取「实时在线人数」更新项。
 *
 * **为什么要有这个共享函数**：看板（``/dashboard/``）的在线人数只认后端实时
 * 下发的 ``onlineUpdates``，而事件有两个来源——
 *
 * - 外部转发过来的（``POST /api/events`` → ``server.ingest()``）；
 * - 本地抓取到的（``monitor.onEvent`` → ``app.js`` 里直接广播）。
 *
 * 两处都得带上 ``onlineUpdates``，否则本地抓到的在线人数永远传不到看板，
 * 表现为「平台标签的实时在线人数不刷新」。
 *
 * @param {Array<object>} list 事件数组（已归一化、带 ``online`` 字段）
 * @param {number} [now] 时间戳，缺省取当前时间
 * @returns {Array<{platform: string, room: string, online: number, updatedAt: number}>}
 */
function buildOnlineUpdates(list, now = Date.now()) {
  const updates = [];
  for (const event of Array.isArray(list) ? list : []) {
    if (!event || typeof event !== "object") continue;
    const online = Number(event.online) || 0;
    if (online <= 0) continue;
    updates.push({
      platform: String(event.platform || ""),
      room: event.room || "",
      online,
      updatedAt: now,
    });
  }
  return updates;
}

/** 默认保留的历史条数：导出功能需要缓存，默认给足。 */
const MAX_EVENTS = 10000;

/** 平台展示配置：颜色、图标、名称。前端也有一份，这里用于后端日志与统计输出。 */
const PLATFORMS = {
  douyin: { label: "抖音", color: "#fe2c55" },
  kuaishou: { label: "快手", color: "#ff7a00" },
  wechat: { label: "视频号", color: "#07c160" },
};

/** 判断一条事件是不是「人数播报」。 */
function isViewerNotice(event) {
  if (event.extra && event.extra.viewer_notice) return true;
  if (event.kind !== "stats") return false;
  return VIEWER_NOTICE_RE.test(String(event.content || ""));
}

class EventStore {
  constructor(limit = MAX_EVENTS) {
    const value = Number(limit);
    this.limit = Number.isFinite(value) && value >= 0 ? Math.floor(value) : MAX_EVENTS;
    this.events = [];
    this.total = 0;
    this.seq = 0;
    /** platform -> {count, kinds: Map<kind, count>} */
    this.platformStats = new Map();
    /** "platform|room" -> {online, updatedAt} 实时在线人数 */
    this.roomOnline = new Map();
    this.startedAt = Date.now();
  }

  /** 追加一条事件，返回带序号与平台配色的事件对象。 */
  push(raw) {
    const platform = String(raw.platform || "unknown");
    const kind = String(raw.kind || "chat");
    const event = {
      id: ++this.seq,
      platform,
      kind,
      room: raw.room || "",
      timestamp: Number(raw.timestamp) || Date.now() / 1000,
      user_id: raw.user_id || "",
      nickname: raw.nickname || "",
      gender: raw.gender || "",
      content: raw.content || "",
      gift_id: raw.gift_id || "",
      gift_name: raw.gift_name || "",
      gift_count: Number(raw.gift_count) || 0,
      gift_value: Number(raw.gift_value) || 0,
      count: Number(raw.count) || 0,
      total: Number(raw.total) || 0,
      online: Number(raw.online) || 0,
      extra: raw.extra && typeof raw.extra === "object" ? raw.extra : {},
    };
    event.viewerNotice = isViewerNotice(event);
    // 旧版抓取端不带 online 字段，从文案里兜底解析
    event.online = extractOnline(event);

    // 缓冲满时丢弃最旧的，保证内存不爆
    if (this.limit > 0) {
      this.events.push(event);
      if (this.events.length > this.limit) {
        this.events.splice(0, this.events.length - this.limit);
      }
    }
    this.total += 1;

    let stat = this.platformStats.get(platform);
    if (!stat) {
      stat = { count: 0, kinds: new Map() };
      this.platformStats.set(platform, stat);
    }
    stat.count += 1;
    stat.kinds.set(kind, (stat.kinds.get(kind) || 0) + 1);

    // 在线人数：按房间记录最新值
    if (event.online > 0) {
      this.roomOnline.set(`${platform}|${event.room}`, {
        platform,
        room: event.room,
        online: event.online,
        updatedAt: Date.now(),
      });
    }
    return event;
  }

  /** 批量追加，返回归一化后的事件数组。 */
  pushMany(list) {
    const accepted = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (item && typeof item === "object") accepted.push(this.push(item));
    }
    return accepted;
  }

  /** 清空全部数据。 */
  clear() {
    this.events.length = 0;
    this.total = 0;
    this.seq = 0;
    this.platformStats.clear();
    this.roomOnline.clear();
  }

  /** 最近 n 条事件（按时间正序返回）。 */
  history(n = 200) {
    const size = Math.max(0, Math.min(Number(n) || 0, this.limit));
    if (size === 0) return [];
    return this.events.slice(-size);
  }

  /**
   * 按条件筛选事件（用于导出）。
   *
   * @param {{platforms?: string[], kinds?: string[], rooms?: string[], since?: number}} filters
   * @param {number} [limit] 最多返回多少条，0 表示不限制
   */
  filter(filters = {}, limit = 0) {
    const platforms = toSet(filters.platforms);
    const kinds = toSet(filters.kinds);
    const rooms = toSet(filters.rooms);
    const since = Number(filters.since) || 0;

    const matched = this.events.filter((event) => {
      if (platforms.size && !platforms.has(event.platform)) return false;
      if (kinds.size && !kinds.has(event.kind)) return false;
      if (rooms.size && !rooms.has(event.room)) return false;
      if (since && event.timestamp < since) return false;
      return true;
    });

    if (limit > 0 && matched.length > limit) return matched.slice(-limit);
    return matched;
  }

  /** 某平台各房间的实时在线人数明细。 */
  roomBreakdown(platform) {
    const rooms = [];
    for (const info of this.roomOnline.values()) {
      if (info.platform === platform) {
        rooms.push({ room: info.room, online: info.online, updatedAt: info.updatedAt });
      }
    }
    rooms.sort((a, b) => b.online - a.online);
    return rooms;
  }

  /**
   * 清掉某个房间的实时在线人数。
   *
   * 房间停止监听（或主播下播）后不会再有人数上报，残留的旧数字会让看板
   * 显示「已经没人看的直播间还有几万人在线」，所以要主动作废。
   *
   * @param {string} platform 平台
   * @param {string} room 房间号
   * @returns {boolean} 是否真的清掉了
   */
  clearRoomOnline(platform, room) {
    return this.roomOnline.delete(`${platform}|${room}`);
  }

  /**
   * 当前所有房间的实时在线人数。
   *
   * 用于给新连接的前端补一份现值：前端刷新页面后不必等到下一次人数上报
   * 才显示数字（这些值只存在内存里，重启后台即失效，仍属「实时」）。
   */
  onlineUpdates() {
    const updates = [];
    for (const info of this.roomOnline.values()) {
      updates.push({
        platform: info.platform,
        room: info.room,
        online: info.online,
        updatedAt: info.updatedAt,
      });
    }
    return updates;
  }

  /** 汇总统计，供前端渲染平台标签与状态栏。 */
  stats() {
    const platforms = [];
    for (const [name, stat] of this.platformStats) {
      const kinds = {};
      for (const [kind, count] of stat.kinds) kinds[kind] = count;
      const rooms = this.roomBreakdown(name);
      platforms.push({
        platform: name,
        label: (PLATFORMS[name] || {}).label || name,
        color: (PLATFORMS[name] || {}).color || "#8b949e",
        count: stat.count,
        kinds,
        // 平台下各直播间在线人数之和
        online: rooms.reduce((sum, r) => sum + r.online, 0),
        rooms,
      });
    }
    platforms.sort((a, b) => b.count - a.count);
    return {
      total: this.total,
      buffered: this.events.length,
      platforms,
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
      serverTime: Date.now(),
    };
  }
}

/** 把逗号分隔字符串或数组统一成 Set。 */
function toSet(value) {
  if (!value) return new Set();
  if (Array.isArray(value)) {
    return new Set(value.map((v) => String(v).trim()).filter(Boolean));
  }
  return new Set(
    String(value)
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );
}

module.exports = {
  EventStore,
  PLATFORMS,
  MAX_EVENTS,
  isViewerNotice,
  extractOnline,
  buildOnlineUpdates,
};
