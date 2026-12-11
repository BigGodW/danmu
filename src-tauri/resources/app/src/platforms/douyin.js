"use strict";

/**
 * 抖音直播间弹幕抓取器。
 *
 * 移植自参考项目 ``DouyinLiveWebFetcher``（AGPL-3.0），并适配本项目的
 * 统一事件模型：原始 protobuf 消息在这里被翻译成 LiveEvent，
 * 上层输出层只面向事件编程。
 */

const zlib = require("zlib");
const path = require("path");
const WebSocket = require("ws");

const { EventKind, createEvent } = require("../events");
const { lookupType } = require("./protobuf");
const {
  generateMsToken,
  generateSignature,
  generateABogus,
  getAcSignature,
  pythonUrlencode,
  JS_DIR,
} = require("./douyin-sign");

const PROTO_FILE = "douyin.proto";
const PKG = "douyin";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0";

/** 直播间状态：0 = 直播中，2 = 已结束。 */
const ROOM_STATUS_TEXT = { 0: "正在直播", 2: "已结束" };

/** 从响应里取某个 cookie 的值。 */
function readSetCookie(headers, name) {
  const list =
    typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const raw of list) {
    const first = String(raw).split(";")[0];
    const index = first.indexOf("=");
    if (index === -1) continue;
    if (first.slice(0, index).trim() === name) return first.slice(index + 1).trim();
  }
  return "";
}

class DouyinFetcher {
  /**
   * @param {{room: string, config: object, onEvent: Function}} options
   */
  constructor(options = {}) {
    this.platform = "douyin";
    this.room = String(options.room || "");
    this.config = options.config || {};
    this.onEvent = options.onEvent || (() => {});

    this.userAgent = this.config.user_agent || USER_AGENT;
    this.ttwid = "";
    this.roomId = "";
    this.ws = null;
    this.stopped = false;
    this._heartbeatTimer = null;
  }

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                            */
  /* ------------------------------------------------------------------ */

  /** 构造并派发一条事件。 */
  emit(kind, fields = {}) {
    // 停止之后不再派发：否则「停止监听」之后还会把尾巴消息转发出去
    if (this.stopped) return null;
    const event = createEvent(this.platform, this.room, kind, fields);
    try {
      this.onEvent(event);
    } catch (err) {
      console.warn(`[douyin] 事件回调执行失败: ${err.message}`);
    }
    return event;
  }

  /** 派发一条错误事件。 */
  emitError(message) {
    return this.emit(EventKind.ERROR, { content: message });
  }

  /** 直播间主页地址。 */
  get liveUrl() {
    return "https://live.douyin.com/";
  }

  /* ------------------------------------------------------------------ */
  /* 房间信息                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * 访问直播首页拿到的 ``ttwid`` cookie，websocket 握手需要。
   */
  async getTtwid() {
    if (this.ttwid) return this.ttwid;

    const cookie = String(this.config.cookie || "");
    if (cookie.includes("ttwid=")) {
      const match = cookie.match(/ttwid=([^;]+)/);
      if (match) {
        this.ttwid = match[1];
        return this.ttwid;
      }
    }

    const resp = await fetch(this.liveUrl, {
      headers: { "User-Agent": this.userAgent },
      signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) throw new Error(`获取 ttwid 失败：HTTP ${resp.status}`);
    this.ttwid = readSetCookie(resp.headers, "ttwid");
    if (!this.ttwid) throw new Error("获取 ttwid 失败，请检查网络或配置 douyin.cookie");
    return this.ttwid;
  }

  /** 直播间内部 room id，与网页地址上的 live_id 不同。 */
  async getRoomId() {
    if (this.roomId) return this.roomId;

    const ttwid = await this.getTtwid();
    const headers = {
      "User-Agent": this.userAgent,
      cookie: `ttwid=${ttwid}&msToken=${generateMsToken()}; __ac_nonce=0123407cc00a9e438deb4`,
    };
    const resp = await fetch(`${this.liveUrl}${this.room}`, {
      headers,
      signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) throw new Error(`房间页返回 HTTP ${resp.status}`);
    const text = await resp.text();
    const match = text.match(/roomId\\":\\"(\d+)\\"/);
    if (!match) throw new Error(`未找到直播间 room_id，请确认房间号 ${this.room} 是否正确`);
    this.roomId = match[1];
    return this.roomId;
  }

  /* ------------------------------------------------------------------ */
  /* 直播间状态                                                          */
  /* ------------------------------------------------------------------ */

  /** 查询直播间开播状态，返回接口中的 ``data`` 字段。 */
  async getRoomStatus() {
    const nonce = await this.getAcNonce();
    const signature = this.getAcSignature(nonce);
    const params = {
      aid: "6383",
      app_name: "douyin_web",
      live_id: "1",
      device_platform: "web",
      language: "zh-CN",
      enter_from: "page_refresh",
      cookie_enabled: "true",
      screen_width: "5120",
      screen_height: "1440",
      browser_language: "zh-CN",
      browser_platform: "Win32",
      browser_name: "Edge",
      browser_version: "140.0.0.0",
      web_rid: this.room,
      room_id_str: await this.getRoomId(),
      enter_source: "",
      is_need_double_stream: "false",
      insert_task_id: "",
      live_reason: "",
      msToken: generateMsToken(),
    };
    const aBogus = generateABogus(params, path.join(JS_DIR, "a_bogus.js"), this.userAgent);
    // 签名与实际请求必须用完全一样的编码，否则服务端校验会失败
    const url = `https://live.douyin.com/webcast/room/web/enter/?${pythonUrlencode(params)}&a_bogus=${aBogus}`;

    const headers = {
      "User-Agent": this.userAgent,
      Referer: `https://live.douyin.com/${this.room}`,
      Cookie: `ttwid=${await this.getTtwid()};__ac_nonce=${nonce}; __ac_signature=${signature}`,
    };
    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (!resp.ok) throw new Error(`直播间状态接口返回 HTTP ${resp.status}`);
    const body = await resp.json();
    return body.data;
  }

  /** 从 www.douyin.com 响应 cookie 中取 ``__ac_nonce``。 */
  async getAcNonce() {
    const resp = await fetch("https://www.douyin.com/", {
      headers: { "User-Agent": this.userAgent },
      signal: AbortSignal.timeout(20000),
    });
    return readSetCookie(resp.headers, "__ac_nonce");
  }

  /** 计算 ``__ac_signature``。 */
  getAcSignature(nonce) {
    return getAcSignature("www.douyin.com", nonce, this.userAgent);
  }

  /* ------------------------------------------------------------------ */
  /* 主流程                                                              */
  /* ------------------------------------------------------------------ */

  /** 建立 websocket 连接并接收数据。 */
  async start() {
    const wss = await this.buildWss();
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      let socket = null;
      try {
        socket = new WebSocket(wss, {
          headers: {
            cookie: `ttwid=${this.ttwid}`,
            "user-agent": this.userAgent,
          },
        });
      } catch (err) {
        finish(err);
        return;
      }
      this.ws = socket;

      socket.on("open", () => {
        console.info(`[douyin] WebSocket 连接成功: room=${this.room}`);
        this.emit(EventKind.STATUS, { content: "WebSocket 连接成功" });
        this._startHeartbeat();
        finish();
      });

      socket.on("message", (data, isBinary) => {
        try {
          this._onMessage(Buffer.isBuffer(data) ? data : Buffer.from(data));
        } catch (err) {
          console.debug(`[douyin] 推送帧解析失败: ${err.message}`);
        }
      });

      socket.on("error", (err) => {
        console.warn(`[douyin] WebSocket 错误: ${err.message}`);
        this.emitError(`WebSocket 错误: ${err.message}`);
        if (!settled) finish(err);
      });

      socket.on("close", () => {
        console.info(`[douyin] WebSocket 连接已关闭: room=${this.room}`);
        this._stopHeartbeat();
        this.emit(EventKind.STATUS, { content: "WebSocket 连接已关闭" });
        if (!settled) finish(new Error("WebSocket 连接已关闭"));
      });
    });

    // 连接建立后一直等待，直到被 stop() 关闭
    while (!this.stopped && this.ws && this.ws.readyState === WebSocket.OPEN) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** 停止抓取。 */
  async stop() {
    this.stopped = true;
    this._stopHeartbeat();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* 关闭失败无需中断 */
      }
      this.ws = null;
    }
  }

  /** 拼接 websocket 地址并附加签名。 */
  async buildWss() {
    const roomId = await this.getRoomId();
    const wss =
      "wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/?app_name=douyin_web" +
      "&version_code=180800&webcast_sdk_version=1.0.14-beta.0" +
      "&update_version_code=1.0.14-beta.0&compress=gzip&device_platform=web&cookie_enabled=true" +
      "&screen_width=1536&screen_height=864&browser_language=zh-CN&browser_platform=Win32" +
      "&browser_name=Mozilla&browser_version=5.0%20(Windows%20NT%2010.0;%20Win64;%20x64)%20" +
      "AppleWebKit/537.36%20(KHTML,%20like%20Gecko)%20Chrome/126.0.0.0%20Safari/537.36" +
      "&browser_online=true&tz_name=Asia/Shanghai" +
      "&cursor=d-1_u-1_fh-7392091211001140287_t-1721106114633_r-1" +
      `&internal_ext=internal_src:dim|wss_push_room_id:${roomId}|wss_push_did:7319483754668557238` +
      "|first_req_ms:1721106114541|fetch_time:1721106114633|seq:1|wss_info:0-1721106114633-0-0|" +
      "wrds_v:7392094459690748497" +
      "&host=https://live.douyin.com&aid=6383&live_id=1&did_rule=3&endpoint=live_pc&support_wrds=1" +
      "&user_unique_id=7319483754668557238&im_path=/webcast/im/fetch/&identity=audience" +
      "&need_persist_msg_count=15&insert_task_id=&live_reason=" +
      `&room_id=${roomId}&heartbeatDuration=0`;
    const signature = generateSignature(wss, path.join(JS_DIR, "sign.js"));
    return `${wss}&signature=${signature}`;
  }

  /* ------------------------------------------------------------------ */
  /* 心跳                                                                */
  /* ------------------------------------------------------------------ */

  /** 定时发送心跳包维持连接。 */
  _startHeartbeat() {
    this._stopHeartbeat();
    const pushFrame = lookupType(PROTO_FILE, `${PKG}.PushFrame`);
    this._heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        const heartbeat = pushFrame.encode(pushFrame.create({ payloadType: "hb" })).finish();
        this.ws.send(heartbeat);
      } catch (err) {
        console.debug(`[douyin] 心跳包发送失败: ${err.message}`);
      }
    }, 5000);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  /** 停止心跳。 */
  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 消息分发                                                            */
  /* ------------------------------------------------------------------ */

  /** 解析推送帧并按消息类型分发。 */
  _onMessage(message) {
    const pushFrame = lookupType(PROTO_FILE, `${PKG}.PushFrame`);
    const responseType = lookupType(PROTO_FILE, `${PKG}.Response`);

    const frame = pushFrame.decode(message);
    const payload = zlib.gunzipSync(Buffer.from(frame.payload));
    const response = responseType.decode(payload);

    if (response.needAck) {
      const ack = pushFrame.encode(
        pushFrame.create({
          logId: frame.logId,
          payloadType: "ack",
          payload: Buffer.from(response.internalExt || "", "utf-8"),
        }),
      ).finish();
      try {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(ack);
      } catch (err) {
        console.debug(`[douyin] ack 发送失败: ${err.message}`);
      }
    }

    for (const item of response.messagesList || []) {
      const handler = DouyinFetcher.HANDLERS[item.method];
      if (!handler) {
        console.debug(`[douyin] 未处理的消息类型: ${item.method}`);
        continue;
      }
      try {
        handler.call(this, item.payload);
      } catch (err) {
        console.debug(`[douyin] 消息 ${item.method} 处理失败: ${err.message}`);
      }
    }
  }

  /** 解码一个指定类型的消息。 */
  static _decode(typeName, payload) {
    const type = lookupType(PROTO_FILE, `${PKG}.${typeName}`);
    return type.decode(payload);
  }

  /* ------------------------------------------------------------------ */
  /* 各类消息 -> 事件                                                    */
  /* ------------------------------------------------------------------ */

  /** 聊天消息。 */
  _parseChatMsg(payload) {
    const message = DouyinFetcher._decode("ChatMessage", payload);
    const user = message.user || {};
    this.emit(EventKind.CHAT, {
      user_id: String(user.id || ""),
      nickname: user.nickName || "",
      content: message.content || "",
    });
  }

  /** 礼物消息。 */
  _parseGiftMsg(payload) {
    const message = DouyinFetcher._decode("GiftMessage", payload);
    const user = message.user || {};
    const gift = message.gift || {};
    this.emit(EventKind.GIFT, {
      user_id: String(user.id || ""),
      nickname: user.nickName || "",
      gift_id: String(gift.id || ""),
      gift_name: gift.name || "",
      gift_count: Number(message.comboCount) || 0,
      gift_value: Number(gift.diamondCount) || 0,
    });
  }

  /** 点赞消息。 */
  _parseLikeMsg(payload) {
    const message = DouyinFetcher._decode("LikeMessage", payload);
    const user = message.user || {};
    this.emit(EventKind.LIKE, {
      user_id: String(user.id || ""),
      nickname: user.nickName || "",
      count: Number(message.count) || 0,
      total: Number(message.total) || 0,
    });
  }

  /** 进入直播间消息。 */
  _parseMemberMsg(payload) {
    const message = DouyinFetcher._decode("MemberMessage", payload);
    const user = message.user || {};
    this.emit(EventKind.MEMBER, {
      user_id: String(user.id || ""),
      nickname: user.nickName || "",
      gender: DouyinFetcher._gender(user.gender),
    });
  }

  /** 关注主播消息。 */
  _parseSocialMsg(payload) {
    const message = DouyinFetcher._decode("SocialMessage", payload);
    const user = message.user || {};
    this.emit(EventKind.FOLLOW, {
      user_id: String(user.id || ""),
      nickname: user.nickName || "",
      count: Number(message.followCount) || 0,
    });
  }

  /** 直播间统计消息。 */
  _parseRoomUserSeqMsg(payload) {
    const message = DouyinFetcher._decode("RoomUserSeqMessage", payload);
    const current = Number(message.total) || 0;
    const total = message.totalPvForAnchor;
    this.emit(EventKind.STATS, {
      content: `当前观看人数: ${current}, 累计观看人数: ${total}`,
      count: current,
      total: /^\d+$/.test(String(total)) ? Number(total) : 0,
      online: current,
      extra: { viewer_notice: true },
    });
  }

  /** 粉丝团消息。 */
  _parseFansclubMsg(payload) {
    const message = DouyinFetcher._decode("FansclubMessage", payload);
    this.emit(EventKind.SYSTEM, { content: message.content || "" });
  }

  /** 直播间状态消息，status == 3 表示下播。 */
  _parseControlMsg(payload) {
    const message = DouyinFetcher._decode("ControlMessage", payload);
    if (Number(message.status) === 3) {
      this.emit(EventKind.STATUS, { content: "直播间已结束" });
      this.stop();
    }
  }

  /** 表情包聊天消息。 */
  _parseEmojiChatMsg(payload) {
    const message = DouyinFetcher._decode("EmojiChatMessage", payload);
    const user = message.user || {};
    this.emit(EventKind.CHAT, {
      user_id: String(user.id || ""),
      nickname: user.nickName || "",
      content: message.defaultContent || "",
      extra: { emoji_id: Number(message.emojiId) || 0 },
    });
  }

  /**
   * 直播间统计信息。
   *
   * ``displayLong`` 形如「30在线观众」，是抖音页面上显示的实时在线人数；
   * 也可能是别的统计口径（点赞数等），所以只在文案确实是「在线观众」
   * 时才当作在线人数上报。
   */
  _parseRoomStatsMsg(payload) {
    const message = DouyinFetcher._decode("RoomStatsMessage", payload);
    let online = 0;
    if (String(message.displayLong || "").endsWith("在线观众")) {
      online = Number(message.displayValue) || 0;
    }
    this.emit(EventKind.STATS, {
      content: message.displayLong || "",
      online,
      extra: { viewer_notice: true },
    });
  }

  /** 直播间信息。 */
  _parseRoomMsg(payload) {
    const message = DouyinFetcher._decode("RoomMessage", payload);
    const common = message.common || {};
    this.emit(EventKind.SYSTEM, { content: `直播间id:${common.roomId}` });
  }

  /** 直播间排行榜。 */
  _parseRankMsg(payload) {
    const message = DouyinFetcher._decode("RoomRankMessage", payload);
    const items = (message.ranksList || []).map((rank) => {
      const user = rank.user || {};
      return `${user.nickName}(${rank.scoreStr})`;
    });
    this.emit(EventKind.SYSTEM, { content: `排行榜: ${items.join(", ")}` });
  }

  /** 直播间流配置。 */
  _parseRoomStreamAdaptationMsg(payload) {
    const message = DouyinFetcher._decode("RoomStreamAdaptationMessage", payload);
    this.emit(EventKind.SYSTEM, { content: `直播间adaptation: ${message.adaptationType}` });
  }

  /** 抖音性别编码：0 未知 / 1 男 / 2 女。 */
  static _gender(value) {
    return { 0: "", 1: "男", 2: "女" }[Number(value) || 0] || "";
  }
}

/** 消息类型 -> 处理函数。 */
DouyinFetcher.HANDLERS = {
  WebcastChatMessage: DouyinFetcher.prototype._parseChatMsg,
  WebcastGiftMessage: DouyinFetcher.prototype._parseGiftMsg,
  WebcastLikeMessage: DouyinFetcher.prototype._parseLikeMsg,
  WebcastMemberMessage: DouyinFetcher.prototype._parseMemberMsg,
  WebcastSocialMessage: DouyinFetcher.prototype._parseSocialMsg,
  WebcastRoomUserSeqMessage: DouyinFetcher.prototype._parseRoomUserSeqMsg,
  WebcastFansclubMessage: DouyinFetcher.prototype._parseFansclubMsg,
  WebcastControlMessage: DouyinFetcher.prototype._parseControlMsg,
  WebcastEmojiChatMessage: DouyinFetcher.prototype._parseEmojiChatMsg,
  WebcastRoomStatsMessage: DouyinFetcher.prototype._parseRoomStatsMsg,
  WebcastRoomMessage: DouyinFetcher.prototype._parseRoomMsg,
  WebcastRoomRankMessage: DouyinFetcher.prototype._parseRankMsg,
  WebcastRoomStreamAdaptationMessage: DouyinFetcher.prototype._parseRoomStreamAdaptationMsg,
};

/** 与 Python ``urllib.parse.urlencode`` 一致的参数编码（保持插入顺序）。 */
module.exports = { Fetcher: DouyinFetcher, DouyinFetcher, ROOM_STATUS_TEXT, encodeParams: pythonUrlencode };
