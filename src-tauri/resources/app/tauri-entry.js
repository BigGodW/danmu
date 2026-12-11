"use strict";

const path = require("path");
const { startApp } = require("./src/app");

async function main() {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";
  const dataDir = process.env.DATA_DIR || path.join(__dirname, "data");
  const app = await startApp({ dataDir, port, host, quiet: true });
  const shownPort = (app.address && app.address.port) || port;
  console.log("DANMU_READY " + shownPort);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("启动失败：", err);
  process.exit(1);
});
