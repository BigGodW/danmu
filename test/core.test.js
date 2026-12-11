"use strict";

/**
 * 核心模块单元测试：事件存储、配置、房间、导出、转发。
 *
 * 运行：npm test
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { EventStore, extractOnline, isViewerNotice, buildOnlineUpdates } = require("../src/store");
const { Config } = require("../src/config");
const { RoomItem, RoomStore } = require("../src/rooms");
const { EventKind, createEvent, toEventDict } = require("../src/events");
const exporter = require("../src/exporter");
const { HttpForwarder, FORWARD_EXCLUDED_KINDS } = require("../src/forwarder");
const { Monitor } = require("../src/monitor");
const { migrateKuaishouCredentials } = require("../src/app");
const { readCredentialsFrom, findCredentialsInDir } = require("../src/credentials");

/** 临时目录。 */
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "node-danmu-test-"));
}

/* ------------------------------------------------------------------ */
/* 事件存储                                                            */
/* ------------------------------------------------------------------ */

test("EventStore：入队、计数与统计", () => {
  const store = new EventStore(100);
  store.push({ platform: "douyin", kind: "chat", nickname: "张三", content: "你好" });
  store.push({ platform: "douyin", kind: "gift", gift_name: "小心心" });
  store.push({ platform: "kuaishou", kind: "chat" });

  assert.strictEqual(store.total, 3);
  assert.strictEqual(store.events.length, 3);

  const stats = store.stats();
  assert.strictEqual(stats.total, 3);
  assert.strictEqual(stats.buffered, 3);
  assert.strictEqual(stats.platforms.length, 2);
  // 按条数降序
  assert.strictEqual(stats.platforms[0].platform, "douyin");
  assert.strictEqual(stats.platforms[0].count, 2);
  assert.strictEqual(stats.platforms[0].kinds.chat, 1);
  assert.strictEqual(stats.platforms[0].kinds.gift, 1);
});

test("EventStore：环形缓冲超限后丢弃最旧数据", () => {
  const store = new EventStore(3);
  for (let i = 0; i < 10; i += 1) {
    store.push({ platform: "douyin", kind: "chat", content: `msg-${i}` });
  }
  assert.strictEqual(store.events.length, 3);
  assert.strictEqual(store.events[0].content, "msg-7");
  assert.strictEqual(store.events[2].content, "msg-9");
  // 总数仍然统计全部
  assert.strictEqual(store.total, 10);
});

test("EventStore：limit=0 时不缓存任何正文", () => {
  const store = new EventStore(0);
  store.push({ platform: "douyin", kind: "chat", content: "不缓存" });
  assert.strictEqual(store.events.length, 0);
  assert.strictEqual(store.total, 1);
  assert.strictEqual(store.history(100).length, 0);
});

test("EventStore：在线人数按房间记录并在统计里汇总", () => {
  const store = new EventStore(100);
  store.push({ platform: "douyin", kind: "stats", room: "A", online: 120 });
  store.push({ platform: "douyin", kind: "stats", room: "B", online: 80 });

  const stats = store.stats();
  const douyin = stats.platforms.find((p) => p.platform === "douyin");
  assert.strictEqual(douyin.online, 200);
  assert.strictEqual(douyin.rooms.length, 2);
  // 房间按在线人数降序
  assert.strictEqual(douyin.rooms[0].room, "A");
  assert.strictEqual(douyin.rooms[0].online, 120);
});

test("extractOnline：从「人数播报」文案里兜底解析在线人数", () => {
  assert.strictEqual(extractOnline({ content: "当前观看人数: 22", online: 0 }), 22);
  assert.strictEqual(extractOnline({ content: "25在线观众", online: 0 }), 25);
  assert.strictEqual(extractOnline({ content: "在线人数: 1.5万", online: 0 }), 15000);
  // 不是人数播报时返回 0
  assert.strictEqual(extractOnline({ content: "普通弹幕", online: 0 }), 0);
});

test("isViewerNotice：识别人数播报", () => {
  assert.strictEqual(isViewerNotice({ kind: "stats", content: "当前观看人数: 3" }), true);
  assert.strictEqual(isViewerNotice({ kind: "chat", content: "当前观看人数: 3" }), false);
  assert.strictEqual(isViewerNotice({ kind: "stats", content: "x", extra: { viewer_notice: true } }), true);
});

test("EventStore：filter 按平台与类型筛选", () => {
  const store = new EventStore(100);
  store.push({ platform: "douyin", kind: "chat", room: "1", content: "a" });
  store.push({ platform: "douyin", kind: "gift", room: "1", content: "b" });
  store.push({ platform: "wechat", kind: "chat", room: "2", content: "c" });

  assert.strictEqual(store.filter({ platforms: "douyin" }).length, 2);
  assert.strictEqual(store.filter({ kinds: "chat" }).length, 2);
  assert.strictEqual(store.filter({ platforms: ["douyin"], kinds: ["gift"] }).length, 1);
  assert.strictEqual(store.filter({ platforms: "douyin,wechat", kinds: "chat" }).length, 2);
  assert.strictEqual(store.filter({ rooms: "2" }).length, 1);
  assert.strictEqual(store.filter({}, 1).length, 1);
});

/* ------------------------------------------------------------------ */
/* 事件模型                                                            */
/* ------------------------------------------------------------------ */

test("createEvent：字段补齐与类型转换", () => {
  const event = createEvent("douyin", "123", EventKind.GIFT, {
    gift_count: "3",
    gift_value: "100",
    online: "42",
  });
  assert.strictEqual(event.platform, "douyin");
  assert.strictEqual(event.room, "123");
  assert.strictEqual(event.gift_count, 3);
  assert.strictEqual(event.gift_value, 100);
  assert.strictEqual(event.online, 42);
  assert.ok(event.timestamp > 0);
});

test("toEventDict：空字段被剔除", () => {
  const event = createEvent("douyin", "123", EventKind.CHAT, { nickname: "张三", content: "hi" });
  const dict = toEventDict(event);
  assert.strictEqual(dict.nickname, "张三");
  assert.ok(!("gift_name" in dict));
  assert.ok(!("count" in dict));
  assert.strictEqual(dict.platform, "douyin");
});

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

test("Config：点分读写", () => {
  const config = new Config({ douyin: { cookie: "ttwid=abc" } });
  assert.strictEqual(config.get("douyin.cookie"), "ttwid=abc");
  assert.strictEqual(config.get("douyin.missing", "fallback"), "fallback");
  assert.strictEqual(config.get("missing.deep", "x"), "x");
  config.set("kuaishou.kww", "KW");
  assert.strictEqual(config.get("kuaishou.kww"), "KW");
});

test("Config：文件不存在时使用兜底数据", () => {
  const dir = tmpDir();
  const config = Config.load(path.join(dir, "nope.json"), { fallback: { douyin: { cookie: "x" } } });
  assert.strictEqual(config.get("douyin.cookie"), "x");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Config：保存后可重新读回", () => {
  const dir = tmpDir();
  const file = path.join(dir, "config.json");
  const config = new Config({ forward: { enabled: true, url: "http://x" } });
  config.save(file);
  const loaded = Config.load(file);
  assert.strictEqual(loaded.get("forward.enabled"), true);
  assert.strictEqual(loaded.get("forward.url"), "http://x");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Config：merge 深合并对象", () => {
  const config = new Config({ douyin: { cookie: "a", user_agent: "b" } });
  config.merge({ douyin: { cookie: "c" } });
  assert.strictEqual(config.get("douyin.cookie"), "c");
  assert.strictEqual(config.get("douyin.user_agent"), "b");
});

/* ------------------------------------------------------------------ */
/* 房间                                                                */
/* ------------------------------------------------------------------ */

test("RoomItem：字典往返与标签", () => {
  const item = new RoomItem({ platform: "douyin", room: "123", note: "备注" });
  const dict = item.toDict();
  assert.deepStrictEqual(dict, { platform: "douyin", room: "123", note: "备注", enabled: true });
  assert.strictEqual(RoomItem.fromDict(dict).room, "123");
  assert.strictEqual(item.key(), "douyin|123");
  assert.ok(item.label().includes("抖音"));
  // 缺字段的字典返回 null
  assert.strictEqual(RoomItem.fromDict({ platform: "douyin" }), null);
  assert.strictEqual(RoomItem.fromDict(null), null);
});

test("RoomStore：保存与读取", () => {
  const dir = tmpDir();
  const store = new RoomStore(path.join(dir, "rooms.json"));
  assert.deepStrictEqual(store.load(), []);

  store.save([new RoomItem({ platform: "wechat", room: "wechat-live" })]);
  const loaded = store.load();
  assert.strictEqual(loaded.length, 1);
  assert.strictEqual(loaded[0].platform, "wechat");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("RoomStore：损坏的文件返回空数组而不是抛错", () => {
  const dir = tmpDir();
  const file = path.join(dir, "rooms.json");
  fs.writeFileSync(file, "{ 这不是 JSON", "utf-8");
  const store = new RoomStore(file);
  assert.deepStrictEqual(store.load(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */

test("exporter：CSV 含表头、BOM 与中文表名", () => {
  const events = [
    {
      platform: "douyin",
      kind: "chat",
      nickname: "张三",
      content: "你好，世界",
      timestamp: 1700000000,
    },
  ];
  const rendered = exporter.render(events, { format: "csv" });
  assert.ok(rendered.body.startsWith("﻿"));
  assert.ok(rendered.body.includes("时间,平台,平台标识,信息类型,类型标识,昵称,内容,Unix时间戳"));
  assert.ok(rendered.body.includes("张三"));
  assert.ok(rendered.body.includes("你好，世界"));
  assert.ok(rendered.contentType.startsWith("text/csv"));
});

test("exporter：CSV 正确转义逗号与引号", () => {
  const events = [
    { platform: "douyin", kind: "chat", nickname: "a,b", content: '说"你好"', timestamp: 1 },
  ];
  const rendered = exporter.render(events, { format: "csv" });
  assert.ok(rendered.body.includes('"a,b"'));
  assert.ok(rendered.body.includes('"说""你好"""'));
});

test("exporter：JSON 输出为数组且中文字段名", () => {
  const events = [
    { platform: "kuaishou", kind: "gift", nickname: "李四", content: "礼物", timestamp: 1 },
  ];
  const rendered = exporter.render(events, { format: "json" });
  const rows = JSON.parse(rendered.body);
  assert.ok(Array.isArray(rows));
  assert.strictEqual(rows[0]["信息类型"], "礼物");
  assert.strictEqual(rows[0]["平台"], "快手");
  assert.strictEqual(rows[0]["类型标识"], "gift");
});

test("exporter：写入文件时自动补扩展名", () => {
  const dir = tmpDir();
  const target = path.join(dir, "out");
  const result = exporter.writeToFile(
    target,
    [{ platform: "douyin", kind: "chat", nickname: "王五", content: "x", timestamp: 1 }],
    { format: "csv" },
  );
  assert.strictEqual(result.ok, true);
  assert.ok(result.path.endsWith(".csv"));
  assert.ok(fs.existsSync(result.path));
  assert.ok(fs.readFileSync(result.path, "utf-8").includes("王五"));
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 转发                                                                */
/* ------------------------------------------------------------------ */

test("HttpForwarder：状态类事件不参与转发", () => {
  const forwarder = new HttpForwarder("http://127.0.0.1:1/api/events", { autoStart: false });
  forwarder.send({ kind: EventKind.CHAT, content: "x" });
  forwarder.send({ kind: EventKind.STATUS, content: "x" });
  forwarder.send({ kind: EventKind.SYSTEM, content: "x" });
  forwarder.send({ kind: EventKind.ERROR, content: "x" });
  assert.strictEqual(forwarder.queue.length, 1);
  assert.strictEqual(FORWARD_EXCLUDED_KINDS.has(EventKind.STATUS), true);
});

test("HttpForwarder：队列超限时丢弃最旧事件", () => {
  const forwarder = new HttpForwarder("http://127.0.0.1:1/api/events", {
    queueSize: 3,
    autoStart: false,
  });
  for (let i = 0; i < 10; i += 1) {
    forwarder.send({ kind: EventKind.CHAT, content: `msg-${i}` });
  }
  assert.strictEqual(forwarder.queue.length, 3);
  assert.strictEqual(forwarder.dropped, 7);
  assert.strictEqual(forwarder.queue[0].content, "msg-7");
});

test("HttpForwarder：空地址时直接忽略事件", () => {
  const forwarder = new HttpForwarder("", { autoStart: false });
  forwarder.send({ kind: EventKind.CHAT, content: "x" });
  assert.strictEqual(forwarder.queue.length, 0);
});

test("HttpForwarder：标记了不转发的事件不进队列", () => {
  const forwarder = new HttpForwarder("http://127.0.0.1:1/api/events", { autoStart: false });
  forwarder.send({ kind: EventKind.STATS, content: "点赞总数: 120", extra: { like_total: true, forward_exclude: true } });
  assert.strictEqual(forwarder.queue.length, 0);

  // 普通统计事件照常转发
  forwarder.send({ kind: EventKind.STATS, content: "当前观看人数: 6", online: 6, extra: { viewer_notice: true } });
  assert.strictEqual(forwarder.queue.length, 1);
});

test("HttpForwarder：停止房间后清掉该房间已排队的消息", () => {
  const forwarder = new HttpForwarder("http://127.0.0.1:1/api/events", { autoStart: false });
  forwarder.send({ platform: "wechat", room: "wechat-live", kind: EventKind.CHAT, content: "a" });
  forwarder.send({ platform: "wechat", room: "wechat-live", kind: EventKind.CHAT, content: "b" });
  forwarder.send({ platform: "douyin", room: "123", kind: EventKind.CHAT, content: "c" });
  assert.strictEqual(forwarder.queue.length, 3);

  const removed = forwarder.purgeRoom("wechat", "wechat-live");
  assert.strictEqual(removed, 2);
  assert.strictEqual(forwarder.queue.length, 1);
  assert.strictEqual(forwarder.queue[0].content, "c");
  assert.strictEqual(forwarder.stats().purged, 2);

  // 清一个不存在的房间不会误删
  assert.strictEqual(forwarder.purgeRoom("kuaishou", "999"), 0);
  assert.strictEqual(forwarder.queue.length, 1);
});

test("Monitor：停止房间会通知上层清理转发队列", async () => {
  const stopped = [];
  const monitor = new Monitor({
    config: {},
    roomStore: { load: () => [], save: () => {} },
    onRoomStopped: (platform, room) => stopped.push(`${platform}|${room}`),
  });

  // 注入一个假的运行态，避免真的去连直播间
  monitor.states.set("wechat|wechat-live", {
    status: "running",
    fetcher: { stop: async () => {} },
    task: null,
  });

  await monitor.stopRoom("wechat", "wechat-live");
  assert.strictEqual(stopped.length, 1);
  assert.strictEqual(stopped[0], "wechat|wechat-live");
  assert.strictEqual(monitor.states.has("wechat|wechat-live"), false);
});

test("停止房间后：转发队列被清空，服务器不再收到该房间的消息", async () => {
  // 按 app.js 的接线方式把 Monitor 与 HttpForwarder 串起来
  const forwarder = new HttpForwarder("http://127.0.0.1:1/api/events", { autoStart: false });
  const monitor = new Monitor({
    config: {},
    roomStore: { load: () => [], save: () => {} },
    onEvent: (event) => forwarder.send(event),
    onRoomStopped: (platform, room) => forwarder.purgeRoom(platform, room),
  });

  monitor.states.set("wechat|wechat-live", {
    status: "running",
    fetcher: { stop: async () => {} },
    task: null,
  });

  monitor.onEvent({ platform: "wechat", room: "wechat-live", kind: "chat", content: "a" });
  monitor.onEvent({ platform: "wechat", room: "wechat-live", kind: "chat", content: "b" });
  monitor.onEvent({ platform: "douyin", room: "123", kind: "chat", content: "c" });
  assert.strictEqual(forwarder.queue.length, 3);

  await monitor.stopRoom("wechat", "wechat-live");
  // 该房间的两条被丢掉，其它房间的不受影响
  assert.strictEqual(forwarder.queue.length, 1);
  assert.strictEqual(forwarder.queue[0].content, "c");
  assert.strictEqual(forwarder.stats().purged, 2);
});

/* ------------------------------------------------------------------ */
/* 跨域（CORS）                                                        */
/* ------------------------------------------------------------------ */

/** 起一个真实的服务实例，用于验证响应头。 */
async function withServer(fn) {
  const { createServer } = require("../src/server");
  const { EventStore } = require("../src/store");
  const { Config } = require("../src/config");
  const server = createServer({ store: new EventStore(10), config: new Config({}) });
  const address = await server.listen(0, "127.0.0.1");
  try {
    await fn(address.port);
  } finally {
    await server.close();
  }
}

test("CORS：非浏览器调用（无 Origin）正常放行", async () => {
  await withServer(async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.strictEqual(res.status, 200);
    // 非浏览器调用不需要 CORS 头
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  });
});

test("CORS：本机来源被放行并回显 Origin", async () => {
  await withServer(async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), `http://127.0.0.1:${port}`);
  });
});

test("CORS：外部来源不被放行（防止本机接口被网页调用）", async () => {
  await withServer(async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: "http://evil.example.com" },
    });
    // 服务本身正常响应，但不给跨域放行标记，浏览器会拦掉读取
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  });
});

test("CORS：预检请求对外部来源不放行", async () => {
  await withServer(async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/rooms`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://evil.example.com",
        "Access-Control-Request-Method": "POST",
      },
    });
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  });
});

/* ------------------------------------------------------------------ */
/* 快手凭据迁移                                                        */
/* ------------------------------------------------------------------ */

test("快手凭据迁移：打包版首次启动会从源码目录导入登录态", () => {
  // 背景：打包版数据目录（userData/data）与源码目录分离，
  // 源码版扫码登录得到的 cookie/kww 不会自动出现在打包版里。
  // 快手弹幕必须登录才能抓（匿名恒 result=2），
  // 于是表现为「exe 版获取失败，npm start 正常」。
  const baseDir = tmpDir();
  const dataDir = tmpDir();
  try {
    // 源码目录里已有登录态
    fs.writeFileSync(
      path.join(baseDir, "config.json"),
      JSON.stringify({
        kuaishou: { cookie: "did=web_src", kww: "KWWSIG", room_user_agent: "UA-SRC" },
      }),
      "utf-8",
    );

    const configFile = path.join(dataDir, "config.json");
    const config = Config.load(configFile, {
      fallback: { kuaishou: { cookie: "", kww: "" } },
    });
    config.set("kuaishou.creds_file", path.join(dataDir, "ks_creds.json"));

    const moved = migrateKuaishouCredentials({ config, dataDir, baseDir, quiet: true });
    assert.strictEqual(moved, true, "应执行迁移");
    assert.strictEqual(config.get("kuaishou.cookie"), "did=web_src");
    assert.strictEqual(config.get("kuaishou.kww"), "KWWSIG");
    assert.strictEqual(config.get("kuaishou.room_user_agent"), "UA-SRC");
    // 凭据文件也要落一份，下次启动直接可用
    assert.ok(fs.existsSync(path.join(dataDir, "ks_creds.json")));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("快手凭据迁移：已有凭据时不覆盖，重复调用也不会重复迁移", () => {
  const baseDir = tmpDir();
  const dataDir = tmpDir();
  try {
    fs.writeFileSync(
      path.join(baseDir, "config.json"),
      JSON.stringify({ kuaishou: { cookie: "did=web_src", kww: "KWWSIG" } }),
      "utf-8",
    );

    const configFile = path.join(dataDir, "config.json");
    const config = Config.load(configFile, {
      fallback: { kuaishou: { cookie: "", kww: "" } },
    });
    config.set("kuaishou.creds_file", path.join(dataDir, "ks_creds.json"));
    config.set("kuaishou.cookie", "did=web_own");
    config.set("kuaishou.kww", "KWW-OWN");

    const moved = migrateKuaishouCredentials({ config, dataDir, baseDir, quiet: true });
    assert.strictEqual(moved, false, "已有凭据时不应迁移");
    assert.strictEqual(config.get("kuaishou.cookie"), "did=web_own", "不应覆盖自己的凭据");

    // 二次调用也应返回 false（幂等）
    assert.strictEqual(
      migrateKuaishouCredentials({ config, dataDir, baseDir, quiet: true }),
      false,
    );
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("快手凭据迁移：凭据文件与配置文件两种格式都能读", () => {
  const dir = tmpDir();
  try {
    // 凭据文件格式
    fs.writeFileSync(
      path.join(dir, "a.json"),
      JSON.stringify({ cookie: "c1", kww: "k1", user_agent: "u1" }),
      "utf-8",
    );
    assert.deepStrictEqual(readCredentialsFrom(path.join(dir, "a.json")), {
      cookie: "c1",
      kww: "k1",
      user_agent: "u1",
    });

    // 配置文件格式
    fs.writeFileSync(
      path.join(dir, "b.json"),
      JSON.stringify({ kuaishou: { cookie: "c2", kww: "k2", room_user_agent: "u2" } }),
      "utf-8",
    );
    assert.deepStrictEqual(readCredentialsFrom(path.join(dir, "b.json")), {
      cookie: "c2",
      kww: "k2",
      user_agent: "u2",
    });

    // 坏文件不应抛异常
    fs.writeFileSync(path.join(dir, "c.json"), "not json", "utf-8");
    assert.deepStrictEqual(readCredentialsFrom(path.join(dir, "c.json")), {
      cookie: "",
      kww: "",
      user_agent: "",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("快手凭据：目录路径规范化后能找到凭据", () => {
  // 用户在管理页里可能填成 "E:/项目\\node-danmu" 或带多余分隔符，
  // 都要能正确找到凭据文件
  const dir = tmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, "ks_creds.json"),
      JSON.stringify({ cookie: "c1", kww: "k1" }),
      "utf-8",
    );

    const variants = [
      dir,
      dir.replace(/\\/g, "/"),
      dir.replace(/\\/g, "/") + "/",
      `"${dir}"`,
      `  ${dir}  `,
    ];
    for (const variant of variants) {
      const found = findCredentialsInDir(variant);
      assert.ok(found, `路径 ${JSON.stringify(variant)} 应能解析`);
      assert.strictEqual(found.cookie, "c1");
      assert.strictEqual(found.kww, "k1");
    }

    // 不存在的目录返回 null
    assert.strictEqual(findCredentialsInDir(path.join(dir, "nope")), null);
    assert.strictEqual(findCredentialsInDir(""), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("快手凭据：只有配置文件时也能找到（kuaishou 节）", () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ kuaishou: { cookie: "c2", kww: "k2" } }),
      "utf-8",
    );
    const found = findCredentialsInDir(dir);
    assert.ok(found);
    assert.strictEqual(found.cookie, "c2");
    assert.strictEqual(found.kww, "k2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 看板实时在线人数同步                                                */
/* ------------------------------------------------------------------ */

/**
 * 起一个带 WebSocket 的服务实例，返回已连接的客户端。
 *
 * 看板（``/dashboard/``）的在线人数只认后端实时下发的 ``onlineUpdates``，
 * 这里模拟前端连上来收消息。
 */
async function withWsServer(fn) {
  const { createServer } = require("../src/server");
  const { Config } = require("../src/config");
  const WebSocket = require("ws");

  const store = new EventStore(50);
  const server = createServer({ store, config: new Config({}) });
  const address = await server.listen(0, "127.0.0.1");

  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  const received = [];
  socket.on("message", (raw) => received.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  try {
    await fn({ port: address.port, received, socket, store });
  } finally {
    socket.close();
    await server.close();
  }
}

/** 等到收到指定类型的消息。 */
async function waitFor(received, type, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = received.find((msg) => msg.type === type);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待消息 ${type} 超时`);
}

test("看板在线人数：buildOnlineUpdates 只保留有效人数", () => {
  const updates = buildOnlineUpdates(
    [
      { platform: "wechat", room: "r1", online: 42 },
      { platform: "douyin", room: "r2", online: 0 },
      { platform: "kuaishou", room: "", online: 7 },
      null,
      { platform: "wechat", room: "r3" },
    ],
    1000,
  );
  assert.strictEqual(updates.length, 2);
  assert.deepStrictEqual(updates[0], {
    platform: "wechat",
    room: "r1",
    online: 42,
    updatedAt: 1000,
  });
  assert.deepStrictEqual(updates[1], {
    platform: "kuaishou",
    room: "",
    online: 7,
    updatedAt: 1000,
  });
  // 非数组输入不应抛异常
  assert.deepStrictEqual(buildOnlineUpdates(null), []);
});

test("看板在线人数：外部推送的事件会带上 onlineUpdates", async () => {
  await withWsServer(async ({ port, received }) => {
    await waitFor(received, "history");
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "wechat",
        room: "wx-room",
        kind: "stats",
        content: "当前观看人数：88",
        online: 88,
      }),
    });
    assert.strictEqual(res.status, 200);

    const msg = await waitFor(received, "event");
    assert.ok(Array.isArray(msg.onlineUpdates), "广播里应带 onlineUpdates");
    assert.strictEqual(msg.onlineUpdates.length, 1);
    assert.strictEqual(msg.onlineUpdates[0].platform, "wechat");
    assert.strictEqual(msg.onlineUpdates[0].room, "wx-room");
    assert.strictEqual(msg.onlineUpdates[0].online, 88);
  });
});

test("看板在线人数：本地抓取到的事件同样会广播 onlineUpdates", async () => {
  // 回归：本地抓取的广播曾经不带 onlineUpdates，
  // 导致看板上的实时在线人数永远停在 0（只有外部转发来的才更新）。
  const { startApp } = require("../src/app");
  const dataDir = tmpDir();
  let app = null;
  try {
    app = await startApp({ dataDir, port: 0, host: "127.0.0.1", quiet: true });
    const messages = [];
    app.server.broadcast = (message) => messages.push(message);

    app.monitor.onEvent({
      platform: "wechat",
      room: "wx-room",
      kind: "stats",
      content: "当前观看人数：66",
      online: 66,
    });

    assert.strictEqual(messages.length, 1);
    assert.ok(Array.isArray(messages[0].onlineUpdates), "本地抓取的广播也要带 onlineUpdates");
    assert.strictEqual(messages[0].onlineUpdates.length, 1);
    assert.strictEqual(messages[0].onlineUpdates[0].platform, "wechat");
    assert.strictEqual(messages[0].onlineUpdates[0].room, "wx-room");
    assert.strictEqual(messages[0].onlineUpdates[0].online, 66);

    // 没有人数的事件不该产生更新项
    app.monitor.onEvent({ platform: "wechat", room: "wx-room", kind: "chat", content: "你好" });
    assert.strictEqual(messages[1].onlineUpdates.length, 0);
  } finally {
    if (app) await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("看板在线人数：新连接会收到当前在线人数补发", async () => {
  await withWsServer(async ({ port, received }) => {
    await fetch(`http://127.0.0.1:${port}/api/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "douyin",
        room: "dy-room",
        kind: "stats",
        online: 123,
      }),
    });

    // 第二个客户端连上来时应直接拿到当前人数，不必等下一次人数上报
    const WebSocket = require("ws");
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    try {
      await new Promise((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const history = await waitFor(messages, "history");
      assert.ok(Array.isArray(history.onlineUpdates), "历史消息里应带 onlineUpdates");
      assert.strictEqual(history.onlineUpdates.length, 1);
      assert.strictEqual(history.onlineUpdates[0].platform, "douyin");
      assert.strictEqual(history.onlineUpdates[0].room, "dy-room");
      assert.strictEqual(history.onlineUpdates[0].online, 123);
    } finally {
      socket.close();
    }
  });
});

test("EventStore：清掉房间后该房间的在线人数作废", () => {
  const store = new EventStore(10);
  store.push({ platform: "wechat", room: "wx", kind: "stats", online: 50 });
  store.push({ platform: "wechat", room: "wx2", kind: "stats", online: 30 });
  assert.strictEqual(store.roomBreakdown("wechat").length, 2);

  assert.strictEqual(store.clearRoomOnline("wechat", "wx"), true);
  assert.strictEqual(store.clearRoomOnline("wechat", "wx"), false, "重复清理应返回 false");
  const rooms = store.roomBreakdown("wechat");
  assert.strictEqual(rooms.length, 1);
  assert.strictEqual(rooms[0].room, "wx2");
  // 统计里的平台在线人数也应同步变化
  assert.strictEqual(store.stats().platforms[0].online, 30);
});

test("Monitor：抓取自行结束（下播）也会通知上层，且只通知一次", async () => {
  const stopped = [];
  const monitor = new Monitor({
    config: { section: () => ({}) },
    roomStore: { load: () => [], save: () => {} },
    onRoomStopped: (platform, room) => stopped.push(`${platform}|${room}`),
    // 假抓取器：start() 立刻结束，等价于「主播下播 / 连接断开」
    createFetcher: () => ({ start: async () => {}, stop: async () => {} }),
  });

  await monitor.startRoom("wechat", "wx-room");
  // 等抓取任务的 finally 跑完
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepStrictEqual(stopped, ["wechat|wx-room"], "抓取结束应通知上层清理");

  // 再手动停一次，不应重复通知
  await monitor.stopRoom("wechat", "wx-room");
  assert.strictEqual(stopped.length, 1, "同一房间只通知一次");
});

test("看板在线人数：房间停止后人数归零并广播", async () => {
  const { startApp } = require("../src/app");
  const dataDir = tmpDir();
  let app = null;
  try {
    app = await startApp({ dataDir, port: 0, host: "127.0.0.1", quiet: true });
    const messages = [];
    app.server.broadcast = (message) => messages.push(message);

    // 先模拟一次带在线人数的抓取事件
    app.monitor.onEvent({
      platform: "wechat",
      room: "wx-room",
      kind: "stats",
      content: "当前观看人数：66",
      online: 66,
    });
    assert.strictEqual(app.store.stats().platforms[0].online, 66);

    // 注入一个假的运行态，避免真的去连直播间
    app.monitor.states.set("wechat|wx-room", {
      status: "running",
      fetcher: { stop: async () => {} },
      task: null,
    });
    await app.monitor.stopRoom("wechat", "wx-room");

    // 存储里的房间人数应被清掉（平台条目仍在，事件数没变）
    const platforms = app.store.stats().platforms;
    assert.strictEqual(platforms.length, 1);
    assert.strictEqual(platforms[0].online, 0, "该房间的人数应作废");
    assert.strictEqual(platforms[0].rooms.length, 0, "房间明细里不应再有该房间");
    // 并广播一条 online = 0 的更新，前端据此移除该房间
    const last = messages[messages.length - 1];
    assert.ok(Array.isArray(last.onlineUpdates));
    assert.strictEqual(last.onlineUpdates.length, 1);
    assert.strictEqual(last.onlineUpdates[0].platform, "wechat");
    assert.strictEqual(last.onlineUpdates[0].room, "wx-room");
    assert.strictEqual(last.onlineUpdates[0].online, 0);
  } finally {
    if (app) await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 快手凭据导入功能已移除                                              */
/* ------------------------------------------------------------------ */

test("管理页：已移除快手凭据导入入口与相关接口", async () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(!/ksImportDir|ksImportBtn|ksImportStatus/.test(html), "管理页不应再有快手凭据导入控件");
  assert.ok(!/import_kuaishou_credentials/.test(html), "管理页不应再调用凭据导入接口");
  assert.ok(!/快手登录态/.test(html), "设置弹窗不应再有「快手登录态」区块");

  const { createServer } = require("../src/server");
  const config = Config.load(path.join(tmpDir(), "config.json"));
  const roomStore = new RoomStore(path.join(tmpDir(), "rooms.json"));
  const store = new EventStore(50);
  const monitor = new Monitor({ config, roomStore, onEvent: (e) => store.push(e) });
  const server = createServer({ store, monitor, config });
  const address = await server.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/api/kuaishou/import-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir: "E:\\直播弹幕项目\\node-danmu" }),
    });
    assert.strictEqual(res.status, 404, "凭据导入接口应已下线");
  } finally {
    await server.close();
  }
});
