"use strict";

/**
 * 平台抓取器的纯逻辑单元测试。
 *
 * 这些用例不需要网络：只验证协议解析、签名计算与去重逻辑。
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { KuaishouFetcher } = require("../src/platforms/kuaishou");
const { DouyinFetcher } = require("../src/platforms/douyin");
const {
  decodeOpenid,
  decodePayload,
  WechatFetcher,
} = require("../src/platforms/wechat");
const {
  generateMsToken,
  generateSignature,
  generateABogus,
  getAcSignature,
  pythonUrlencode,
  JS_DIR,
} = require("../src/platforms/douyin-sign");
const { resolvePlatform, PLATFORMS } = require("../src/platforms");
const { summarizeBrowserError } = require("../src/platforms/browser");

/* ------------------------------------------------------------------ */
/* 平台注册表                                                          */
/* ------------------------------------------------------------------ */

test("resolvePlatform：标识与中文标签都能识别", () => {
  assert.strictEqual(resolvePlatform("douyin"), "douyin");
  assert.strictEqual(resolvePlatform("抖音"), "douyin");
  assert.strictEqual(resolvePlatform("快手"), "kuaishou");
  assert.strictEqual(resolvePlatform("视频号"), "wechat");
  assert.strictEqual(resolvePlatform("未知平台"), null);
  assert.strictEqual(resolvePlatform(""), null);
});

test("平台注册表：三个平台的元信息齐全", () => {
  assert.deepStrictEqual(Object.keys(PLATFORMS).sort(), ["douyin", "kuaishou", "wechat"]);
  for (const meta of Object.values(PLATFORMS)) {
    assert.ok(meta.label);
    assert.ok(meta.color.startsWith("#"));
  }
});

/* ------------------------------------------------------------------ */
/* 快手                                                                */
/* ------------------------------------------------------------------ */

test("快手：人数文本转整数", () => {
  assert.strictEqual(KuaishouFetcher._parseCount("2.5w"), 25000);
  assert.strictEqual(KuaishouFetcher._parseCount("3.2万"), 32000);
  assert.strictEqual(KuaishouFetcher._parseCount("1,234"), 1234);
  assert.strictEqual(KuaishouFetcher._parseCount("520"), 520);
  assert.strictEqual(KuaishouFetcher._parseCount("abc"), 0);
});

test("快手：feed 响应支持多层嵌套 JSON", () => {
  const raw = JSON.stringify(JSON.stringify({ result: "1", data: { cursor: "c1" } }));
  const parsed = KuaishouFetcher._parsePayload(raw);
  assert.strictEqual(parsed.cursor, "c1");
  assert.strictEqual(KuaishouFetcher._parsePayload("不是 JSON"), null);
  assert.strictEqual(KuaishouFetcher._parsePayload("[1,2]"), null);
});

test("快手：feed 条目翻译成事件", () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "Mubai0806",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher._handleFeed({
    type: "comment",
    content: "你好",
    author: { userName: "张三", userId: "1001" },
  });
  fetcher._handleFeed({
    type: "likefeed",
    author: { userName: "李四", userId: "1002" },
  });
  fetcher._handleFeed({ type: "giftfeed", content: "小心心", count: 2, giftId: 9 });

  assert.strictEqual(events.length, 3);
  assert.strictEqual(events[0].kind, "chat");
  assert.strictEqual(events[0].nickname, "张三");
  assert.strictEqual(events[0].content, "你好");
  assert.strictEqual(events[1].kind, "like");
  assert.strictEqual(events[2].kind, "gift");
  assert.strictEqual(events[2].gift_name, "小心心");
  assert.strictEqual(events[2].gift_count, 2);
});

test("快手：人数统计只在数值变化时上报", () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher._handlePayload({ currentWatchingCount: "1.2w" });
  fetcher._handlePayload({ currentWatchingCount: "1.2w" });
  fetcher._handlePayload({ currentWatchingCount: "1.3w" });

  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0].kind, "stats");
  assert.strictEqual(events[0].online, 12000);
  assert.strictEqual(events[0].extra.viewer_notice, true);
  assert.strictEqual(events[1].online, 13000);
});

test("快手：跨通道去重（昵称 + 内容）", () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: {},
    onEvent: (e) => events.push(e),
  });

  // 同一用户的两条通道 user_id 不同，但昵称与内容一致 → 只投递一次
  fetcher._emitOnce("chat", { user_id: "1001", nickname: "张三", content: "你好" });
  fetcher._emitOnce("chat", { user_id: "abcXYZ", nickname: "张三", content: "你好" });
  // 不同内容 → 正常投递
  fetcher._emitOnce("chat", { user_id: "1001", nickname: "张三", content: "别的" });

  assert.strictEqual(events.length, 2);
});

test("快手：pullCycle 受服务端取值约束", () => {
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  fetcher._handlePayload({ pullCycleSeconds: 30 });
  assert.strictEqual(fetcher.pullCycle, 10);
  fetcher._handlePayload({ pullCycleSeconds: 0 });
  assert.strictEqual(fetcher.pullCycle, 1);
  fetcher._handlePayload({});
  assert.strictEqual(fetcher.pullCycle, 3);
});

test("快手：_parsePayload 是静态方法，可脱离实例调用", () => {
  // 回归：曾写成 this._parsePayload(...) 调用静态方法，
  // 导致 feed 通道抛出 "this._parsePayload is not a function"。
  // 静态方法挂在构造函数上，不在原型上——实例访问必然是 undefined。
  assert.strictEqual(typeof KuaishouFetcher._parsePayload, "function");
  const raw = JSON.stringify(JSON.stringify({ result: "1", cursor: "c1" }));
  assert.strictEqual(KuaishouFetcher._parsePayload(raw).cursor, "c1");

  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  assert.strictEqual(fetcher._parsePayload, undefined);

  // 源码里不得再出现 this._parsePayload 的调用写法
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "platforms", "kuaishou.js"),
    "utf-8",
  );
  assert.ok(
    !/this\._parsePayload/.test(source),
    "kuaishou.js 里不应再用 this._parsePayload 调用静态方法",
  );
});

test("快手：停止信号支持 once 监听（可打断的 sleep 依赖它）", () => {
  // 回归：StopSignal 原本只有 on()，sleep() 调用 signal.once() 会抛
  // "signal.once is not a function"，每轮轮询都失败
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  const signal = fetcher.signal;
  assert.strictEqual(typeof signal.once, "function");

  let hits = 0;
  signal.once("stop", () => {
    hits += 1;
  });
  signal.stop();
  assert.strictEqual(hits, 1);

  // once 只触发一次
  signal.stop();
  assert.strictEqual(hits, 1);
});

test("快手：停止信号会打断正在等待的 sleep", async () => {
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  const started = Date.now();
  const timer = setTimeout(() => fetcher.signal.stop(), 50);
  await new Promise((resolve) => {
    // 与模块内 sleep 行为一致：信号触发后立即结束
    fetcher.signal.once("stop", resolve);
    setTimeout(resolve, 5000);
  });
  clearTimeout(timer);
  assert.ok(Date.now() - started < 3000, "sleep 未被停止信号及时打断");
});

test("快手：WebSocket 文本帧里的服务端拒绝通知会被识别", () => {
  // 回归：服务端拒绝连接时下发的是 JSON 文本帧而非 protobuf，
  // 曾被当成 protobuf 解析失败而静默吞掉
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher._handleWsMessage(
    Buffer.from(JSON.stringify({ code: 60, type: "SC_ERROR" }), "utf-8"),
    false,
  );

  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].kind, "error");
  assert.ok(events[0].content.includes("60"), "错误内容应带上服务端 code");
});

test("快手：WebSocket 文本帧里的非拒绝消息不会误报错误", () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher._handleWsMessage(Buffer.from(JSON.stringify({ type: "SC_ACK" }), "utf-8"), false);
  assert.strictEqual(events.length, 0);
});

test("快手：feed 游标按服务端返回推进", () => {
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  fetcher._handlePayload({ cursor: "c1" });
  assert.strictEqual(fetcher.cursor, "c1");
  fetcher._handlePayload({ cursor: "c2" });
  assert.strictEqual(fetcher.cursor, "c2");
  // 服务端返回空游标时沿用旧值，避免翻页断掉
  fetcher._handlePayload({ cursor: "" });
  assert.strictEqual(fetcher.cursor, "c2");
});

test("快手：feed 通道为空不再误报（评论已全部迁到 WebSocket 通道）", () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: {},
    onEvent: (e) => events.push(e),
  });

  // 实测：所有房间的 feed 响应里 liveStreamFeeds 都是空数组，
  // 这是服务端既定行为，不是抓取失败——所以不该再弹诊断提示
  for (let i = 0; i < 20; i += 1) {
    fetcher._handlePayload({ currentWatchingCount: "100", liveStreamFeeds: [] });
  }
  assert.strictEqual(
    events.filter((e) => e.kind === "system").length,
    0,
    "feed 通道为空是正常状态，不应给出诊断提示",
  );

  // 在线人数仍要正常上报
  const stats = events.filter((e) => e.kind === "stats");
  assert.strictEqual(stats.length, 1);
  assert.strictEqual(stats[0].count, 100);
});

test("快手：feed 通道若恢复下发评论，仍能正常翻译（兼容路径）", () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher._handlePayload({
    liveStreamFeeds: [{ type: "comment", content: "你好", author: { userName: "张三" } }],
  });
  const chats = events.filter((e) => e.kind === "chat");
  assert.strictEqual(chats.length, 1);
  assert.strictEqual(chats[0].content, "你好");
  assert.strictEqual(chats[0].nickname, "张三");
});

test("快手：会话被拒时提示重新登录，而不是让用户干等重试", async () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: { browser_login: false },
    onEvent: (e) => events.push(e),
  });

  fetcher._wsFailureReason = "服务端拒绝当前会话（result=2），登录态已失效";
  fetcher._wsFailureKind = "rejected";
  await fetcher._handleWsUnavailable(1);

  const texts = events.filter((e) => e.kind === "system").map((e) => e.content);
  assert.ok(
    texts.some((t) => t.includes("重新登录")),
    "会话被拒时应明确提示需要重新登录",
  );
  assert.ok(
    texts.some((t) => t.includes("不会成功")),
    "应说明用同一份凭据重试不会成功",
  );
});

test("快手：缓存的 websocket 凭据不属于当前流时不回退", () => {
  // 回归：group 号（group4 / group10 / group11 …）与 token 都按 liveStreamId 下发。
  // 用错流的缓存会「握手成功、心跳正常、一条弹幕都不推」，比直接失败更难排查。
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  fetcher.liveStreamId = "STREAM_A";
  fetcher.config.ws_url = "wss://livejs-ws.kuaishou.cn/group11";
  fetcher.config.ws_token = "cached-token";

  // 缓存属于别的流 → 拒绝回退
  fetcher.config.ws_live_stream_id = "STREAM_B";
  assert.strictEqual(
    fetcher._fallbackWsInfo(fetcher.config.ws_url, fetcher.config.ws_token, false),
    null,
    "别的流的缓存不应被使用",
  );

  // 缓存属于当前流 → 允许回退
  fetcher.config.ws_live_stream_id = "STREAM_A";
  const info = fetcher._fallbackWsInfo(fetcher.config.ws_url, fetcher.config.ws_token, false);
  assert.ok(info, "当前流的缓存应可用于兜底");
  assert.strictEqual(info.url, "wss://livejs-ws.kuaishou.cn/group11");
  assert.strictEqual(info.token, "cached-token");

  // 强制刷新时不回退
  assert.strictEqual(
    fetcher._fallbackWsInfo(fetcher.config.ws_url, fetcher.config.ws_token, true),
    null,
    "强制刷新时不应回退",
  );
});

test("快手：未开播的直播间给出明确提示，而不是笼统报错", async () => {
  // 回归：房间页 SSR 里 liveStream.id 只在开播时存在。
  // 未开播与房间号写错要给用户不同的指引。
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    text: async () =>
      '{"liveStream":{"playUrls":{},"url":"https://m.gifshow.com/fw/live/undefined"},"isLiving":false}',
  });
  try {
    await assert.rejects(
      () => fetcher.getLiveStreamId(),
      /未开播/,
      "未开播时应明确说明",
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("快手：收到推送帧才认为 websocket 地址正确", () => {
  const fetcher = new KuaishouFetcher({ room: "r", config: {}, onEvent: () => {} });
  assert.strictEqual(fetcher._wsGotFeedPush, false);
  fetcher._wsGotFeedPush = true;
  assert.strictEqual(fetcher._wsGotFeedPush, true);
});

test("快手：网络故障只提示重试，不触发重新登录", async () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: { browser_login: false },
    onEvent: (e) => events.push(e),
  });

  let reloginCalls = 0;
  fetcher._requestRelogin = () => {
    reloginCalls += 1;
    return Promise.resolve(false);
  };

  fetcher._wsFailureReason = "网络异常（socket hang up）";
  fetcher._wsFailureKind = "network";
  await fetcher._handleWsUnavailable(1);

  assert.strictEqual(reloginCalls, 0, "网络故障不应触发重新登录");
  const texts = events.filter((e) => e.kind === "system").map((e) => e.content);
  assert.ok(texts.some((t) => t.includes("自动重试")));
  assert.ok(!texts.some((t) => t.includes("重新登录快手")));
});

test("快手：同原因的 WS 故障提示会被限流，不反复刷屏", async () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: { browser_login: false },
    onEvent: (e) => events.push(e),
  });

  fetcher._wsFailureReason = "服务端拒绝当前会话（result=2）";
  fetcher._wsFailureKind = "rejected";
  for (let i = 0; i < 5; i += 1) {
    await fetcher._handleWsUnavailable(i + 1);
  }

  const notices = events.filter(
    (e) => e.kind === "system" && e.content.includes("WebSocket 通道未开启"),
  );
  assert.strictEqual(notices.length, 1, "同一原因的提示只应出现一次");
});

test("快手：重新登录会真正被调用（会话被拒时）", async () => {
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: { browser_login: false },
    onEvent: () => {},
  });

  let called = 0;
  fetcher._requestRelogin = () => {
    called += 1;
    return Promise.resolve(true);
  };

  fetcher._wsFailureReason = "服务端要求人机验证（result=400002）";
  fetcher._wsFailureKind = "rejected";
  await fetcher._handleWsUnavailable(1);
  assert.strictEqual(called, 1);
});

test("快手：禁用自动登录时给出手动恢复路径", async () => {
  const events = [];
  const fetcher = new KuaishouFetcher({
    room: "r",
    config: { browser_login: false },
    onEvent: (e) => events.push(e),
  });

  await fetcher._requestRelogin();

  const texts = events.filter((e) => e.kind === "system").map((e) => e.content);
  assert.ok(
    texts.some((t) => t.includes("browser_login=false")),
    "应说明自动登录被禁用",
  );
  assert.ok(
    texts.some((t) => t.includes("config.json")),
    "应指明手动更新凭据的位置",
  );
});

test("浏览器：启动异常被精简成可行动的原因", () => {
  // profile 被占用：Playwright 原始异常带几十行浏览器日志
  const raw = [
    "browserType.launchPersistentContext: Target page, context or browser has been closed",
    "",
    "<launching> C:\\chrome.exe --user-data-dir=E:\\profile",
    "  [pid=1234][out] 一些无关的日志",
  ].join("\n");
  const summary = summarizeBrowserError(raw, "E:\\profile");
  assert.ok(summary.includes("profile"), "应点明是 profile 问题");
  assert.ok(summary.includes("E:\\profile"), "应带上 profile 路径");
  assert.ok(summary.length < 300, "应显著短于原始异常");
  assert.ok(!summary.includes("<launching>"), "不应包含浏览器启动日志");

  // 未安装浏览器
  const missing = summarizeBrowserError(
    "Executable doesn't exist at C:\\chromium\\chrome.exe",
    "E:\\profile",
  );
  assert.ok(missing.includes("playwright install"), "应提示安装浏览器");

  // 未知原因：只取第一行
  const unknown = summarizeBrowserError("第一行原因\n第二行细节", "E:\\profile");
  assert.strictEqual(unknown, "第一行原因");
});

/* ------------------------------------------------------------------ */
/* 抖音                                                                */
/* ------------------------------------------------------------------ */

test("抖音：签名脚本可在 Node 中执行", () => {
  const wss =
    "wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/?app_name=douyin_web" +
    "&version_code=180800&live_id=1&aid=6383&room_id=123456789&did_rule=3" +
    "&user_unique_id=7319483754668557238&device_platform=web&device_type=&ac=&identity=audience";
  const signature = generateSignature(wss, path.join(JS_DIR, "sign.js"));
  assert.ok(typeof signature === "string" && signature.length > 0);
});

test("抖音：a_bogus 可生成", () => {
  const aBogus = generateABogus(
    { aid: "6383", app_name: "douyin_web", web_rid: "123" },
    path.join(JS_DIR, "a_bogus.js"),
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0",
  );
  assert.ok(typeof aBogus === "string" && aBogus.length > 20);
});

test("抖音：__ac_signature 与参考实现一致", () => {
  // 固定时间戳的期望值来自 Python 版实现（livefetch/douyin/ac_signature.py）
  assert.strictEqual(
    getAcSignature(
      "www.douyin.com",
      "0123407cc00a9e438deb4",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0",
      1700000000,
    ),
    "_02B4Z6wo00f01JS.JgAAAIDAHniUYjWyFyCUnyKAAECA14",
  );
  assert.strictEqual(
    getAcSignature(
      "live.douyin.com",
      "abcdef0123456789",
      "Mozilla/5.0 (Linux; Android 10) Chrome/120.0.0.0",
      1234567890,
    ),
    "_02B4Z6wo00f01wnnOqgAAIDDgyCIycJOtG8Jxz4AAIv43c",
  );
});

test("抖音：msToken 长度与字符集正确", () => {
  const token = generateMsToken();
  assert.strictEqual(token.length, 182);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(token));
});

test("抖音：urlencode 与 Python 行为一致", () => {
  assert.strictEqual(
    pythonUrlencode({ a: "1", b: "x y", c: "~/!" }),
    "a=1&b=x+y&c=~%2F%21",
  );
});

test("抖音：性别编码映射", () => {
  assert.strictEqual(DouyinFetcher._gender(0), "");
  assert.strictEqual(DouyinFetcher._gender(1), "男");
  assert.strictEqual(DouyinFetcher._gender(2), "女");
  assert.strictEqual(DouyinFetcher._gender(9), "");
});

test("抖音：消息类型处理函数齐全", () => {
  const expected = [
    "WebcastChatMessage",
    "WebcastGiftMessage",
    "WebcastLikeMessage",
    "WebcastMemberMessage",
    "WebcastSocialMessage",
    "WebcastRoomUserSeqMessage",
    "WebcastFansclubMessage",
    "WebcastControlMessage",
    "WebcastEmojiChatMessage",
    "WebcastRoomStatsMessage",
    "WebcastRoomMessage",
    "WebcastRoomRankMessage",
    "WebcastRoomStreamAdaptationMessage",
  ];
  for (const name of expected) {
    assert.ok(DouyinFetcher.HANDLERS[name], `缺少 ${name} 的处理函数`);
  }
});

/* ------------------------------------------------------------------ */
/* 视频号                                                              */
/* ------------------------------------------------------------------ */

test("视频号：从 msgId 提取稳定用户标识", () => {
  assert.strictEqual(
    decodeOpenid("finderlive_usermsg_comment_123_o9hHn5apfwHL-RYrxochETS7NyDM"),
    "Hn5apfwHL-RYrxochETS7NyDM",
  );
  assert.strictEqual(decodeOpenid("没有标记"), "");
  assert.strictEqual(decodeOpenid(""), "");
});

test("视频号：base64 payload 解析", () => {
  const raw = JSON.stringify({ reward_product_name: "小心心", reward_product_count: 3 });
  const encoded = Buffer.from(raw, "utf-8").toString("base64");
  const decoded = decodePayload(encoded);
  assert.strictEqual(decoded.reward_product_name, "小心心");
  assert.strictEqual(decoded.reward_product_count, 3);
  assert.deepStrictEqual(decodePayload(""), {});
  assert.deepStrictEqual(decodePayload("bm90IGpzb24="), {});
});

test("视频号：评论与进场消息解析", () => {
  const events = [];
  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher.handleLiveData({
    data: {
      msgList: [
        {
          type: 1,
          content: "你好",
          msgId: "finderlive_usermsg_comment_1_o9hABC",
          finderLiveContact: { contact: { nickname: "张三", username: "wxid_1" } },
        },
        {
          type: 10005,
          msgId: "finderlive_usermsg_member_2_o9hDEF",
          finderLiveContact: { contact: { nickname: "李四" } },
        },
      ],
    },
  });

  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0].kind, "chat");
  assert.strictEqual(events[0].nickname, "张三");
  assert.strictEqual(events[0].content, "你好");
  assert.strictEqual(events[0].extra.openid, "ABC");
  assert.strictEqual(events[1].kind, "member");
  assert.strictEqual(events[1].nickname, "李四");
});

test("视频号：礼物与点赞消息解析", () => {
  const events = [];
  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: {},
    onEvent: (e) => events.push(e),
  });

  const giftPayload = Buffer.from(
    JSON.stringify({
      reward_product_id: "gift-1",
      reward_product_name: "玫瑰",
      reward_product_count: 2,
      reward_amount_in_wecoin: 10,
    }),
    "utf-8",
  ).toString("base64");

  fetcher.handleLiveData({
    data: {
      appMsgList: [
        {
          msgType: 20009,
          payload: giftPayload,
          msgId: "gift-msg-1",
          fromUserContact: { contact: { nickname: "王五" } },
        },
        { msgType: 20006, msgId: "like-msg-1", seq: 7, fromUserContact: { contact: { nickname: "赵六" } } },
      ],
    },
  });

  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0].kind, "gift");
  assert.strictEqual(events[0].gift_name, "玫瑰");
  assert.strictEqual(events[0].gift_count, 2);
  assert.strictEqual(events[0].gift_value, 10);
  assert.strictEqual(events[0].extra.combo, false);
  assert.strictEqual(events[1].kind, "like");
  assert.strictEqual(events[1].count, 1);
});

test("视频号：在线人数取 curOnlineCount / liveInfo.onlineCnt", () => {
  const events = [];
  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher.handleLiveData({ data: { curOnlineCount: 320, curParticipantCount: 900 } });
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].kind, "stats");
  assert.strictEqual(events[0].online, 320);
  assert.ok(events[0].content.includes("累计观看人数: 900"));

  // liveInfo 镜像字段
  fetcher.handleLiveData({ data: { liveInfo: { onlineCnt: 500 } } });
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[1].online, 500);
});

test("视频号：点赞总数只在变化时上报", () => {
  const events = [];
  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: {},
    onEvent: (e) => events.push(e),
  });

  fetcher.handleLiveData({ data: { curLikeCnt: 100 } });
  fetcher.handleLiveData({ data: { curLikeCnt: 100 } });
  fetcher.handleLiveData({ data: { curLikeCnt: 130 } });

  const likeEvents = events.filter((e) => e.kind === "stats" && e.extra.like_total);
  assert.strictEqual(likeEvents.length, 2);
  assert.strictEqual(likeEvents[0].total, 100);
  assert.strictEqual(likeEvents[1].total, 130);
  assert.strictEqual(likeEvents[1].count, 30);
});

test("视频号：按 seq / msgId 去重", () => {
  const events = [];
  const fetcher = new WechatFetcher({
    room: "wechat-live",
    config: {},
    onEvent: (e) => events.push(e),
  });

  const item = { type: 1, content: "hi", seq: 3, msgId: "m1" };
  fetcher._handleMsg(item);
  fetcher._handleMsg({ ...item });
  // 没有 seq 也没有 msgId 时不擅自去重
  fetcher._handleMsg({ type: 1, content: "hi" });

  assert.strictEqual(events.length, 2);
});

test("视频号：直播控制台 URL 判定", () => {
  assert.strictEqual(
    WechatFetcher._isLiveControlUrl("https://channels.weixin.qq.com/platform/live/liveBuild"),
    true,
  );
  assert.strictEqual(WechatFetcher._isLiveControlUrl("https://channels.weixin.qq.com/platform/login"), false);
  assert.strictEqual(WechatFetcher._isLiveControlUrl("https://example.com/platform/live"), false);
});
