"use strict";

/**
 * 房间监控编排。
 *
 * 负责：
 * - 按房间启停抓取器，并跟踪运行状态（事件数、错误、启动时间）；
 * - 把抓取到的事件统一交给上层（存储 / 广播 / 转发）；
 * - 维护房间列表（增删改查、持久化）。
 */

const { RoomItem, RoomStore } = require("./rooms");
const { createFetcher, resolvePlatform } = require("./platforms");

/** 一个房间的运行状态。 */
class RoomState {
  constructor(item) {
    this.item = item;
    this.fetcher = null;
    this.task = null;
    this.eventCount = 0;
    this.startedAt = 0;
    this.error = "";
    this.status = "stopped"; // stopped | starting | running | error
    /** 是否已经通知过「本房间已结束」，避免重复清理 */
    this.stopNotified = false;
  }

  toDict() {
    return {
      platform: this.item.platform,
      room: this.item.room,
      note: this.item.note,
      enabled: this.item.enabled,
      label: this.item.label(),
      status: this.status,
      running: this.status === "running" || this.status === "starting",
      eventCount: this.eventCount,
      startedAt: this.startedAt,
      error: this.error,
    };
  }
}

class Monitor {
  /**
   * @param {{config: object, roomStore: RoomStore, onEvent: Function, onRoomStopped?: Function}} options
   */
  constructor(options = {}) {
    this.config = options.config;
    this.roomStore = options.roomStore || new RoomStore(options.roomsFile);
    this.onEvent = options.onEvent || (() => {});
    /**
     * 房间被停止时的回调（转发器据此清掉该房间已排队的消息）。
     * @param {string} platform 平台
     * @param {string} room 房间号
     */
    this.onRoomStopped = options.onRoomStopped || (() => {});
    /** 抓取器工厂（测试时可注入假的抓取器） */
    this.createFetcher = options.createFetcher || createFetcher;
    /** key -> RoomState */
    this.states = new Map();
  }

  /** 读取房间列表。 */
  listRooms() {
    return this.roomStore.load();
  }

  /** 保存房间列表。 */
  saveRooms(rooms) {
    return this.roomStore.save(rooms);
  }

  /** 新增房间；房间号重复时返回已存在项。 */
  addRoom(platform, room, note = "") {
    const key = resolvePlatform(platform);
    if (!key) return { ok: false, error: `未知平台：${platform}` };
    // 视频号抓的是「当前正在直播」的频道，不需要房间号，用占位符代替
    const roomId = key === "wechat" ? String(room || "").trim() || "wechat-live" : String(room || "").trim();
    if (!roomId) return { ok: false, error: "房间号不能为空" };

    const rooms = this.listRooms();
    if (rooms.some((item) => item.platform === key && item.room === roomId)) {
      return { ok: false, error: "该房间已存在" };
    }
    rooms.push(new RoomItem({ platform: key, room: roomId, note: String(note || "") }));
    this.saveRooms(rooms);
    return { ok: true, rooms };
  }

  /** 修改房间（房间号或备注）。 */
  updateRoom(platform, room, patch = {}) {
    const key = resolvePlatform(platform);
    if (!key) return { ok: false, error: `未知平台：${platform}` };
    const rooms = this.listRooms();
    const target = rooms.find((item) => item.platform === key && item.room === String(room || ""));
    if (!target) return { ok: false, error: "房间不存在" };

    if (patch.room !== undefined && patch.room !== null) {
      let newRoom = String(patch.room).trim();
      // 视频号无需房间号，留空时沿用占位符
      if (!newRoom && key === "wechat") newRoom = "wechat-live";
      if (!newRoom) return { ok: false, error: "房间号不能为空" };
      if (rooms.some((item) => item !== target && item.platform === key && item.room === newRoom)) {
        return { ok: false, error: "该房间已存在" };
      }
      // 运行中的房间改号需要重启抓取
      if (newRoom !== target.room) {
        this.stopRoom(key, target.room);
        target.room = newRoom;
      }
    }
    if (patch.note !== undefined) target.note = String(patch.note || "");
    if (patch.enabled !== undefined) target.enabled = Boolean(patch.enabled);

    this.saveRooms(rooms);
    return { ok: true, rooms, room: target.toDict() };
  }

  /** 删除房间（同时停止抓取）。 */
  removeRoom(platform, room) {
    const key = resolvePlatform(platform);
    if (!key) return { ok: false, error: `未知平台：${platform}` };
    this.stopRoom(key, String(room || ""));
    const rooms = this.listRooms();
    const next = rooms.filter((item) => !(item.platform === key && item.room === String(room || "")));
    if (next.length === rooms.length) return { ok: false, error: "房间不存在" };
    this.saveRooms(next);
    return { ok: true, rooms: next };
  }

  /**
   * 启动一个房间的抓取。
   *
   * @param {string} platform 平台
   * @param {string} room 房间号
   * @returns {{ok: boolean, error?: string}}
   */
  async startRoom(platform, room) {
    const key = resolvePlatform(platform);
    if (!key) return { ok: false, error: `未知平台：${platform}` };
    const roomId = String(room || "").trim();
    if (!roomId) return { ok: false, error: "房间号不能为空" };

    const stateKey = `${key}|${roomId}`;
    const existing = this.states.get(stateKey);
    if (existing && (existing.status === "running" || existing.status === "starting")) {
      return { ok: true, already: true, state: existing.toDict() };
    }

    const state = new RoomState(new RoomItem({ platform: key, room: roomId }));
    state.status = "starting";
    this.states.set(stateKey, state);

    const section = { ...this.config.section(key) };
    // 抓取器需要知道配置文件位置，登录成功后才能把凭据写回去
    section.config_path = this.config.path;
    let fetcher;
    try {
      fetcher = this.createFetcher(key, {
        room: roomId,
        config: section,
        onEvent: (event) => this._handleEvent(state, event),
      });
    } catch (err) {
      state.status = "error";
      state.error = err.message;
      return { ok: false, error: err.message };
    }

    state.fetcher = fetcher;
    state.task = (async () => {
      try {
        await fetcher.start();
      } catch (err) {
        state.status = "error";
        state.error = String(err.message || err);
        console.error(`[monitor] ${key}/${roomId} 抓取异常：${state.error}`);
      } finally {
        if (state.status !== "error") state.status = "stopped";
        state.task = null;
        // 抓取自行结束（主播下播 / 连接断开 / 登录失败）：
        // 房间已经没有数据了，通知上层清理残留（转发队列、在线人数）
        this._notifyRoomStopped(state, key, roomId);
      }
    })();

    // 让 start() 里的首次连接有机会跑起来
    await new Promise((resolve) => setImmediate(resolve));
    if (state.status === "starting") state.status = "running";
    return { ok: true, state: state.toDict() };
  }

  /** 停止一个房间的抓取。 */
  async stopRoom(platform, room) {
    const key = resolvePlatform(platform);
    if (!key) return { ok: false, error: `未知平台：${platform}` };
    const stateKey = `${key}|${String(room || "")}`;
    const state = this.states.get(stateKey);
    if (!state) return { ok: true, stopped: false };
    try {
      if (state.fetcher && typeof state.fetcher.stop === "function") {
        await state.fetcher.stop();
      }
    } catch (err) {
      console.warn(`[monitor] 停止 ${stateKey} 失败：${err.message}`);
    }
    if (state.task) {
      try {
        await state.task;
      } catch {
        /* 忽略任务异常，错误已记录在 state.error */
      }
    }
    state.status = "stopped";
    state.fetcher = null;
    this.states.delete(stateKey);
    // 通知上层：这个房间已经停了，排队待发的消息不要再发出去。
    // 抓取器在 stop() 里已置停止标记，之后不会再产生新事件，所以清一次就够。
    this._notifyRoomStopped(state, key, String(room || ""));
    return { ok: true, stopped: true };
  }

  /**
   * 通知上层某个房间已经结束（只会通知一次）。
   *
   * 「手动停止」和「抓取自行结束」可能先后发生（比如下播时刚好点了停止），
   * 用 ``state.stopNotified`` 保证只清理一次。
   *
   * @param {object} state 房间状态
   * @param {string} platform 平台
   * @param {string} room 房间号
   */
  _notifyRoomStopped(state, platform, room) {
    if (state && state.stopNotified) return;
    if (state) state.stopNotified = true;
    try {
      this.onRoomStopped(platform, room);
    } catch (err) {
      console.warn(`[monitor] 停止 ${platform}/${room} 后的清理失败：${err.message}`);
    }
  }

  /** 启动所有已启用的房间。 */
  async startAll() {
    const rooms = this.listRooms().filter((item) => item.enabled);
    const results = [];
    for (const item of rooms) {
      results.push(await this.startRoom(item.platform, item.room));
    }
    return { ok: true, results };
  }

  /** 停止所有房间。 */
  async stopAll() {
    for (const stateKey of Array.from(this.states.keys())) {
      const [platform, room] = stateKey.split("|");
      await this.stopRoom(platform, room);
    }
    return { ok: true };
  }

  /** 全部房间的运行状态。 */
  state() {
    const rooms = this.listRooms();
    return rooms.map((item) => {
      const state = this.states.get(item.key());
      if (state) return state.toDict();
      return new RoomState(item).toDict();
    });
  }

  /** 当前正在运行的房间数量。 */
  runningCount() {
    let count = 0;
    for (const state of this.states.values()) {
      if (state.status === "running" || state.status === "starting") count += 1;
    }
    return count;
  }

  /** 停止所有抓取器（进程退出时调用）。 */
  async dispose() {
    await this.stopAll();
  }

  /** 内部：处理抓取器抛来的事件。 */
  _handleEvent(state, event) {
    state.eventCount += 1;
    try {
      this.onEvent(event);
    } catch (err) {
      console.warn(`[monitor] 事件处理失败：${err.message}`);
    }
  }
}

module.exports = { Monitor, RoomState };
