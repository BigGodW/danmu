"use strict";

/**
 * 端到端验证：走完整服务链路检查快手事件是否实时流入。
 *
 * 1. 连上服务端的 WebSocket，订阅全部事件；
 * 2. 调 ``POST /api/rooms/start`` 启动指定快手房间；
 * 3. 收集事件，按类型统计，并打印弹幕内容。
 *
 * 用法：
 *   node tools/kuaishou-e2e.js <房间号> [端口] [秒数]
 */

const WebSocket = require("ws");

const room = process.argv[2] || "";
const port = Number(process.argv[3]) || 8799;
const seconds = Number(process.argv[4]) || 45;

if (!room) {
  console.error("用法：node tools/kuaishou-e2e.js <房间号> [端口] [秒数]");
  process.exit(1);
}

const BASE = `http://127.0.0.1:${port}`;

async function main() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const byKind = {};
  const chats = [];

  ws.on("message", (raw) => {
    let msg = null;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || msg.type !== "event") return;
    for (const event of msg.events || []) {
      byKind[event.kind] = (byKind[event.kind] || 0) + 1;
      if (event.kind === "chat") {
        chats.push(`${event.nickname || "?"}: ${event.content || ""}`);
      }    }
  });

  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  console.log(`已连接 ws://127.0.0.1:${port}/ws`);

  const res = await fetch(`${BASE}/api/rooms/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform: "kuaishou", room }),
  });
  const started = await res.json();
  console.log(`启动房间 ${room}：${JSON.stringify(started).slice(0, 200)}`);

  await new Promise((r) => setTimeout(r, seconds * 1000));

  const state = await (await fetch(`${BASE}/api/rooms`)).json();
  const item = (state.rooms || []).find(
    (r) => r.platform === "kuaishou" && r.room === room,
  );
  console.log(`\n房间状态：${JSON.stringify(item || "未找到").slice(0, 300)}`);
  console.log(`事件统计：${JSON.stringify(byKind)}`);
  console.log(`弹幕 ${chats.length} 条：`);
  for (const c of chats.slice(0, 15)) console.log(`  ${c.slice(0, 90)}`);

  await fetch(`${BASE}/api/rooms/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform: "kuaishou", room }),
  });
  ws.close();
  process.exit(0);
}

main().catch((err) => {
  console.error("验证失败：", err.message);
  process.exit(1);
});
