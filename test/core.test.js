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

const { EventStore, extractOnline, isViewerNotice } = require("../src/store");
const { Config } = require("../src/config");
const { RoomItem, RoomStore } = require("../src/rooms");
const { EventKind, createEvent, toEventDict } = require("../src/events");
const exporter = require("../src/exporter");
const { HttpForwarder, FORWARD_EXCLUDED_KINDS } = require("../src/forwarder");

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
