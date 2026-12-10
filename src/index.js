"use strict";

/**
 * node-danmu 入口。
 *
 * 把三块拼在一起：
 *   抓取器（src/platforms/*）→ 事件存储 + WebSocket 广播 + 外部转发
 *
 * 启动：node src/index.js
 * 环境变量：
 *   PORT        监听端口，默认 8787
 *   HOST        监听地址，默认 0.0.0.0
 *   MAX_EVENTS  历史缓冲条数，默认 10000
 *   DATA_DIR    配置与房间文件所在目录，默认项目根目录
 */

const { startApp } = require("./app");

async function main() {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "0.0.0.0";

  const app = await startApp({ port, host });

  const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
  const shownPort = app.address && app.address.port ? app.address.port : port;

  console.log("弹幕聚合后台已启动");
  console.log(`  管理页      http://${shown}:${shownPort}/`);
  console.log(`  聚合看板    http://${shown}:${shownPort}/dashboard/`);
  console.log(`  推送接口    POST http://${shown}:${shownPort}/api/events`);
  console.log(`  WebSocket   ws://${shown}:${shownPort}/ws`);
  console.log(`  配置文件    ${app.configFile}`);
  console.log(`  房间文件    ${app.roomsFile}`);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n收到 ${signal}，正在关闭…`);
    await app.close();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("启动失败：", err);
  process.exit(1);
});
