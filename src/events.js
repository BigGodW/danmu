"use strict";

/**
 * 统一事件模型。
 *
 * 抖音、快手、视频号三端的直播消息协议完全不同，但业务语义一致：
 * 聊天 / 礼物 / 点赞 / 进场 / 关注 / 等级 / 统计 / 状态。
 * 本模块把这些语义统一成 LiveEvent，上层（转发、落盘、看板）只面向这一种结构编程。
 */

/** 事件类型常量。 */
const EventKind = {
  CHAT: "chat", // 弹幕 / 聊天消息
  GIFT: "gift", // 礼物
  LIKE: "like", // 点赞（快手称「点亮」，统一归到本类型）
  MEMBER: "member", // 进场
  FOLLOW: "follow", // 关注主播
  LEVEL_UP: "levelup", // 等级提升
  STATS: "stats", // 统计（在线人数、点赞总数等）
  STATUS: "status", // 直播间状态（开播 / 关播 / 暂停）
  SYSTEM: "system", // 平台系统提示
  ERROR: "error", // 错误
};

EventKind.ALL = [
  EventKind.CHAT,
  EventKind.GIFT,
  EventKind.LIKE,
  EventKind.MEMBER,
  EventKind.FOLLOW,
  EventKind.LEVEL_UP,
  EventKind.STATS,
  EventKind.STATUS,
  EventKind.SYSTEM,
  EventKind.ERROR,
];

/** 事件类型 -> 中文标签，控制台输出与前端展示保持一致。 */
const KIND_LABELS = {
  [EventKind.CHAT]: "聊天msg",
  [EventKind.GIFT]: "礼物msg",
  [EventKind.LIKE]: "点赞msg",
  [EventKind.MEMBER]: "进场msg",
  [EventKind.FOLLOW]: "关注msg",
  [EventKind.LEVEL_UP]: "等级msg",
  [EventKind.STATS]: "统计msg",
  [EventKind.STATUS]: "状态msg",
  [EventKind.SYSTEM]: "系统msg",
  [EventKind.ERROR]: "错误msg",
};

/** 判断一个值是否为空（空串 / 0 / 空对象 / null / undefined）。 */
function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (value === "" || value === 0) return true;
  if (typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value).length === 0;
  }
  return false;
}

/**
 * 构造一条归一化事件。
 *
 * 字段与 Python 版 LiveEvent 一一对应，缺失的字段用默认值补齐，
 * 这样上层代码可以放心地读取任意字段。
 */
function createEvent(platform, room, kind, fields = {}) {
  return {
    platform: String(platform),
    room: String(room || ""),
    kind: String(kind || EventKind.CHAT),
    timestamp: Number(fields.timestamp) || Date.now() / 1000,

    // 用户信息
    user_id: fields.user_id || "",
    nickname: fields.nickname || "",
    gender: fields.gender || "",
    content: fields.content || "",

    // 礼物信息
    gift_id: fields.gift_id || "",
    gift_name: fields.gift_name || "",
    gift_count: Number(fields.gift_count) || 0,
    gift_value: Number(fields.gift_value) || 0,

    // 计数信息：点赞条数 / 在线人数 / 累计人数 等
    count: Number(fields.count) || 0,
    total: Number(fields.total) || 0,

    // 该直播间的实时在线人数，后台据此在平台标签上显示「实时在线人数」
    online: Number(fields.online) || 0,

    // 平台特有字段
    extra: fields.extra && typeof fields.extra === "object" ? fields.extra : {},
  };
}

/**
 * 转成可直接 JSON 序列化的对象，空字段会被剔除（与 Python 版行为一致）。
 */
function toEventDict(event) {
  const keep = new Set(["platform", "room", "kind", "timestamp"]);
  const out = {};
  for (const [key, value] of Object.entries(event)) {
    if (keep.has(key) || !isEmptyValue(value)) out[key] = value;
  }
  return out;
}

module.exports = { EventKind, KIND_LABELS, createEvent, toEventDict, isEmptyValue };
