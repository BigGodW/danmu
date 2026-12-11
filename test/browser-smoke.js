"use strict";

/**
 * 浏览器冒烟测试。
 *
 * 启动一个临时后台，用真实浏览器验证：
 * 1. 管理页能加载、房间列表能渲染；
 * 2. WebSocket 实时事件能进页面（无需刷新）；
 * 3. 增删改房间可用；
 * 4. 导出接口返回正确的 CSV / JSON；
 * 5. Vue 聚合看板能加载并连上 WebSocket。
 *
 * 运行：node test/browser-smoke.js
 */

const assert = require("node:assert");
const path = require("path");
const os = require("os");
const fs = require("fs");
const { chromium } = require("playwright");

const { Config } = require("../src/config");
const { RoomStore } = require("../src/rooms");
const { EventStore } = require("../src/store");
const { Monitor } = require("../src/monitor");
const { createServer } = require("../src/server");

/** 临时数据目录，避免污染真实配置。 */
function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "node-danmu-smoke-"));
}

async function main() {
  const tmpDir = makeTempDir();
  const config = Config.load(path.join(tmpDir, "config.json"));
  config.set("forward.enabled", false);

  const roomStore = new RoomStore(path.join(tmpDir, "rooms.json"));
  const store = new EventStore(500);
  const monitor = new Monitor({ config, roomStore, onEvent: (e) => store.push(e) });
  const server = createServer({ store, monitor, config });
  const address = await server.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  console.log(`[smoke] 后台已启动：${base}`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err.message || err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });

  try {
    /* ---------- 1. 管理页加载 ---------- */
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#roomList", { timeout: 10000 });
    assert.ok(await page.isVisible("#events"), "事件区应可见");
    console.log("[smoke] ✓ 管理页加载成功");

    /* ---------- 2. 添加房间 ---------- */
    await page.selectOption("#newPlatform", "douyin");
    await page.fill("#newRoom", "123456789");
    await page.fill("#newNote", "冒烟测试房间");
    await page.click("#addRoom");
    await page.waitForFunction(
      () => document.querySelectorAll("#roomList .room").length === 1,
      { timeout: 8000 },
    );
    const roomName = await page.textContent("#roomList .room .name");
    assert.ok(roomName.includes("抖音"), `房间名应含平台名，实际：${roomName}`);
    console.log(`[smoke] ✓ 添加房间成功：${roomName.trim()}`);

    /* ---------- 3. WebSocket 实时事件 ---------- */
    await fetch(`${base}/api/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "douyin",
        room: "123456789",
        kind: "chat",
        nickname: "测试用户",
        content: "这是一条冒烟测试弹幕",
        online: 128,
      }),
    });
    await page.waitForFunction(
      () => document.querySelectorAll("#events .event").length >= 1,
      { timeout: 8000 },
    );
    const body = await page.textContent("#events .event:last-child .body");
    assert.ok(body.includes("测试用户"), `事件应显示昵称，实际：${body}`);
    assert.ok(body.includes("冒烟测试弹幕"), `事件应显示内容，实际：${body}`);
    const badge = await page.textContent("#events .event:last-child .ev-badge");
    assert.strictEqual(badge.trim(), "弹幕", `类型徽标应为「弹幕」，实际：${badge}`);
    console.log(`[smoke] ✓ WebSocket 实时事件已上屏：${body.trim()}`);

    /* ---------- 4. 类型过滤胶囊 ---------- */
    const chatChip = page.locator("#filters .chip", { hasText: "弹幕" }).first();
    await chatChip.click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector("#events .event");
        return el && el.style.display === "none";
      },
      { timeout: 5000 },
    );
    await chatChip.click();
    console.log("[smoke] ✓ 类型过滤胶囊可用");

    /* ---------- 4b. 新消息自动滚动到底部 ---------- */
    // 一次性灌 60 条，事件区必然溢出，验证最后一条始终在可视区底部
    for (let i = 0; i < 60; i += 1) {
      await fetch(`${base}/api/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: "douyin",
          room: "123456789",
          kind: "chat",
          nickname: "滚动测试",
          content: `滚动测试消息 ${i}`,
        }),
      });
    }
    await page.waitForFunction(
      () => document.querySelectorAll("#events .event").length >= 60,
      { timeout: 8000 },
    );
    // 等待一帧，让最后一次滚动生效
    await page.waitForTimeout(300);
    const atBottom = await page.evaluate(() => {
      const el = document.getElementById("events");
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      return { gap, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
    });
    assert.ok(
      atBottom.gap <= 48,
      `新消息到达后应自动滚动到底部，实际距底部 ${atBottom.gap}px`,
    );
    // 最后一条就是最新一条
    const lastBody = await page.textContent("#events .event:last-child .body");
    assert.ok(lastBody.includes("滚动测试消息 59"), `最后一条应为最新消息，实际：${lastBody}`);
    console.log(`[smoke] ✓ 新消息自动滚动到底部（距底部 ${atBottom.gap}px）`);

    /* ---------- 4c. 手动上翻后不再自动跟随 ---------- */
    await page.evaluate(() => {
      document.getElementById("events").scrollTop = 0;
    });
    await page.waitForTimeout(200);
    for (let i = 0; i < 3; i += 1) {
      await fetch(`${base}/api/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: "douyin",
          room: "123456789",
          kind: "chat",
          nickname: "滚动测试",
          content: `上翻测试消息 ${i}`,
        }),
      });
    }
    await page.waitForFunction(
      () => document.querySelectorAll("#events .event").length >= 63,
      { timeout: 8000 },
    );
    await page.waitForTimeout(300);
    const afterManual = await page.evaluate(() => {
      const el = document.getElementById("events");
      return { gap: el.scrollHeight - el.scrollTop - el.clientHeight };
    });
    assert.ok(
      afterManual.gap > 48,
      `用户已上翻时不应被强行拉到底部，实际距底部 ${afterManual.gap}px`,
    );
    console.log("[smoke] ✓ 手动上翻后停止自动跟随");

    /* ---------- 5. 双击编辑房间 ---------- */
    await page.dblclick("#roomList .room");
    await page.waitForSelector("#roomModal.open", { timeout: 5000 });
    await page.fill("#editNote", "改过的备注");
    await page.click("#saveRoom");
    await page.waitForFunction(
      () => {
        const el = document.querySelector("#roomList .room .meta");
        return el && !el.textContent.includes("冒烟测试房间");
      },
      { timeout: 5000 },
    );
    console.log("[smoke] ✓ 双击编辑房间可用");

    /* ---------- 6. 导出接口 ---------- */
    const csv = await fetch(`${base}/api/export?platforms=douyin&kinds=chat&format=csv`);
    // 按原始字节校验 BOM：Response.text() 会在解码时把 BOM 吃掉
    const csvBytes = Buffer.from(await csv.arrayBuffer());
    assert.deepStrictEqual(
      Array.from(csvBytes.subarray(0, 3)),
      [0xef, 0xbb, 0xbf],
      "CSV 应带 UTF-8 BOM",
    );
    const csvText = csvBytes.toString("utf8");
    assert.ok(csvText.includes("测试用户"), "CSV 应包含昵称");
    assert.ok(csvText.split("\r\n").length >= 2, "CSV 应有表头与数据行");

    const json = await fetch(`${base}/api/export?platforms=douyin&kinds=chat&format=json`);
    const jsonRows = await json.json();
    assert.ok(Array.isArray(jsonRows) && jsonRows.length >= 1, "JSON 应为数组");
    assert.strictEqual(jsonRows[0]["信息类型"], "弹幕");
    console.log(`[smoke] ✓ 导出接口正常（CSV ${csvText.split("\r\n").length - 1} 行 / JSON ${jsonRows.length} 条）`);

    /* ---------- 7. 删除房间 ---------- */
    await page.click("#roomList .room .ops .btn.danger");
    await page.waitForFunction(
      () => document.querySelectorAll("#roomList .room").length === 0,
      { timeout: 8000 },
    );
    console.log("[smoke] ✓ 删除房间成功");

    /* ---------- 8. Vue 聚合看板 ---------- */
    const dash = await browser.newPage();
    const dashErrors = [];
    dash.on("pageerror", (err) => dashErrors.push(String(err.message || err)));
    await dash.goto(`${base}/dashboard/`, { waitUntil: "networkidle" });
    await dash.waitForSelector("#app", { timeout: 10000 });
    const appHtml = await dash.innerHTML("#app");
    assert.ok(appHtml.length > 50, "看板应渲染出内容");
    assert.ok(dashErrors.length === 0, `看板不应有脚本错误：${dashErrors.join("; ")}`);
    console.log("[smoke] ✓ Vue 聚合看板加载成功");

    /* ---------- 8b. 看板不展示系统 / 状态 / 统计类提示 ---------- */
    // 灌入各类事件：只有 chat / gift 应该出现在看板里
    const kindsToPost = [
      { kind: "chat", nickname: "看板用户", content: "看板聊天消息" },
      { kind: "gift", nickname: "看板用户", content: "送出了 小心心 x1", gift_name: "小心心", gift_count: 1 },
      { kind: "system", content: "正在启动浏览器，打开视频号直播后台：https://example.com" },
      { kind: "status", content: "已连接直播间，liveStreamId=y5XDUdVQ_cM" },
      { kind: "stats", content: "点赞总数: 59（+6）" },
    ];
    for (const item of kindsToPost) {
      await fetch(`${base}/api/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "douyin", room: "123456789", ...item }),
      });
    }
    await dash.waitForFunction(
      () => document.querySelectorAll(".feed .card").length >= 2,
      { timeout: 8000 },
    );
    await dash.waitForTimeout(300);
    const dashBodies = await dash.$$eval(".feed .card .body", (els) =>
      els.map((el) => el.textContent || ""),
    );
    assert.ok(
      dashBodies.some((t) => t.includes("看板聊天消息")),
      `看板应显示聊天消息，实际：${JSON.stringify(dashBodies)}`,
    );
    assert.ok(
      dashBodies.some((t) => t.includes("小心心")),
      `看板应显示礼物消息，实际：${JSON.stringify(dashBodies)}`,
    );
    for (const forbidden of ["正在启动浏览器", "已连接直播间", "点赞总数"]) {
      assert.ok(
        !dashBodies.some((t) => t.includes(forbidden)),
        `看板不应显示系统类消息「${forbidden}」，实际：${JSON.stringify(dashBodies)}`,
      );
    }
    // 设置抽屉里也不该再出现「系统 / 状态 / 统计」这三个失效的过滤芯片
    await dash.click(".topbar .icon-btn");
    await dash.waitForSelector(".drawer", { timeout: 5000 });
    const chipLabels = await dash.$$eval(".drawer .kind-chip span", (els) =>
      els.map((el) => (el.textContent || "").trim()),
    );
    for (const gone of ["系统", "状态", "统计"]) {
      assert.ok(
        !chipLabels.includes(gone),
        `设置抽屉不应出现「${gone}」过滤芯片，实际：${JSON.stringify(chipLabels)}`,
      );
    }
    console.log(`[smoke] ✓ 看板已过滤系统 / 状态 / 统计消息（可见类型：${chipLabels.join("、")}）`);
    await dash.close();

    /* ---------- 9. 页面无脚本错误 ---------- */
    assert.ok(errors.length === 0, `页面不应有脚本错误：${errors.join("; ")}`);
    console.log("[smoke] ✓ 管理页无脚本错误");
  } finally {
    await browser.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log("\n浏览器冒烟测试全部通过 ✓");
}

main().catch((err) => {
  console.error("\n[smoke] 失败：", err.message || err);
  process.exit(1);
});
