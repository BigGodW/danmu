"use strict";

/**
 * 房间列表的读写。
 *
 * 数据文件 ``rooms.json`` 是一个数组，每项形如::
 *
 *     {"platform": "douyin", "room": "763601864203", "note": "", "enabled": true}
 */

const fs = require("fs");
const path = require("path");

/** 平台中文名。 */
const PLATFORM_LABELS = {
  douyin: "抖音",
  kuaishou: "快手",
  wechat: "视频号",
};

/** 导出文件里显示的信息类型名（与页面上的类型胶囊保持一致）。 */
const EXPORT_KIND_LABELS = {
  chat: "弹幕",
  gift: "礼物",
  like: "点赞",
  member: "进场",
  follow: "关注",
  levelup: "等级",
  stats: "统计",
  status: "状态",
  system: "系统",
  error: "错误",
};

/** 一个监控房间。 */
class RoomItem {
  constructor({ platform, room, note = "", enabled = true } = {}) {
    this.platform = String(platform || "").trim();
    this.room = String(room || "").trim();
    this.note = String(note || "");
    this.enabled = Boolean(enabled);
  }

  /** 房间唯一标识：平台 + 房间号。 */
  key() {
    return `${this.platform}|${this.room}`;
  }

  /** 页面上显示的标题。 */
  label() {
    const name = PLATFORM_LABELS[this.platform] || this.platform;
    if (this.platform === "wechat") return `${name} · 当前直播`;
    return `${name} · ${this.room}`;
  }

  toDict() {
    return {
      platform: this.platform,
      room: this.room,
      note: this.note,
      enabled: this.enabled,
    };
  }

  /** 从字典还原；缺字段或非字典返回 null。 */
  static fromDict(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const platform = String(data.platform || "").trim();
    const room = String(data.room || "").trim();
    if (!platform || !room) return null;
    return new RoomItem({
      platform,
      room,
      note: String(data.note || ""),
      enabled: data.enabled === undefined ? true : Boolean(data.enabled),
    });
  }
}

/** 房间列表的读写。 */
class RoomStore {
  constructor(filePath) {
    this.path = filePath;
  }

  /** 读取房间列表；文件缺失或损坏时返回空数组。 */
  load() {
    if (!this.path || !fs.existsSync(this.path)) return [];
    try {
      const raw = fs.readFileSync(this.path, "utf-8");
      const data = JSON.parse(raw);
      if (!Array.isArray(data)) return [];
      return data.map((item) => RoomItem.fromDict(item)).filter(Boolean);
    } catch (err) {
      console.warn(`[rooms] 读取 ${this.path} 失败：${err.message}`);
      return [];
    }
  }

  /** 保存房间列表。 */
  save(rooms) {
    if (!this.path) throw new Error("没有可用的房间配置路径");
    const list = (Array.isArray(rooms) ? rooms : []).map((item) =>
      item instanceof RoomItem ? item.toDict() : item,
    );
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    fs.writeFileSync(this.path, `${JSON.stringify(list, null, 2)}\n`, "utf-8");
    return list;
  }
}

module.exports = { RoomItem, RoomStore, PLATFORM_LABELS, EXPORT_KIND_LABELS };
