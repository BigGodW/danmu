"use strict";

/**
 * Electron 主进程。
 *
 * 打包成独立 app 时的入口。职责：
 *
 * 1. 启动内置的 HTTP 服务（复用 {@link module:app} 的启动逻辑，与纯 Node 模式同一套代码）；
 * 2. 打开管理窗口，指向服务的管理页；
 * 3. 退出时优雅关闭服务与抓取器。
 *
 * **打包后的两个关键差异**
 *
 * - **数据目录**：源码运行时用项目根目录，打包后必须用
 *   ``app.getPath('userData')``——装到 Program Files 是只读的，
 *   配置 / 房间 / 凭据 / 浏览器 profile 都写不进去。
 * - **静态资源**：``public/`` 与 ``web/dist/`` 在 asar 里，
 *   读文件要用 ``asarUnpack`` 后的真实路径（Electron 能直接读 asar，
 *   但为了稳妥统一走 {@link resolveResource}）。
 */

const path = require("path");
const { app, BrowserWindow, shell, dialog } = require("electron");

const { startApp } = require("../src/app");

/** 窗口标题。 */
const WINDOW_TITLE = "弹幕聚合后台";

/** 主窗口引用（全局保存，防止被 GC 回收）。 */
let mainWindow = null;

/** 运行中的应用实例。 */
let runningApp = null;

/**
 * 找一个空闲端口。
 *
 * 8787 可能被开发中的实例或别的程序占用，占用时顺延，
 * 不要直接抛错让用户什么都做不了。
 *
 * @param {number} start 起始端口
 * @returns {Promise<number>} 可用端口
 */
async function findFreePort(start) {
  const net = require("net");
  for (let port = start; port < start + 50; port += 1) {
    const free = await new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.once("listening", () => server.close(() => resolve(true)));
      server.listen(port, "127.0.0.1");
    });
    if (free) return port;
  }
  throw new Error(`端口 ${start} ~ ${start + 49} 都被占用了`);
}

/** 创建主窗口。 */
async function createWindow(port) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: WINDOW_TITLE,
    show: false,
    backgroundColor: "#0f172a",
    autoHideMenuBar: true,
    webPreferences: {
      // 管理页要连本机的 WebSocket，用 file:// 加载会跨域受限
      // 因此统一走 http://127.0.0.1:<port>
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // 等页面渲染完再显示，避免白屏闪烁
  mainWindow.once("ready-to-show", () => mainWindow.show());

  // 外部链接用系统浏览器打开，不在应用内导航
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/** 应用启动。 */
async function bootstrap() {
  // 单实例：第二次启动时聚焦已有窗口，避免端口打架
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // 打包后数据目录用用户数据目录；开发时沿用项目根目录
  const dataDir = app.isPackaged
    ? path.join(app.getPath("userData"), "data")
    : path.join(__dirname, "..");

  const port = await findFreePort(Number(process.env.PORT || 8787));

  runningApp = await startApp({
    dataDir,
    port,
    host: "127.0.0.1",
    quiet: true,
  });

  const shownPort = runningApp.address && runningApp.address.port ? runningApp.address.port : port;
  console.log(`[app] 服务已启动：http://127.0.0.1:${shownPort}/`);
  console.log(`[app] 数据目录：${dataDir}`);
  // 明确打印凭据文件位置——排查「exe 版抓不到弹幕」时第一眼就要看到它
  console.log(`[app] 快手凭据：${runningApp.config.get("kuaishou.creds_file") || "(未配置)"}`);

  await createWindow(shownPort);
}

/** 应用退出前的清理。 */
app.on("window-all-closed", () => {
  // Windows 上关掉窗口即退出；macOS 保留在后台
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", async () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    const port = runningApp && runningApp.address ? runningApp.address.port : 8787;
    await createWindow(port);
  }
});

app.on("before-quit", async (event) => {
  if (!runningApp) return;
  const app_ = runningApp;
  runningApp = null;
  event.preventDefault();
  try {
    await app_.close();
  } catch {
    /* 忽略 */
  }
  app.quit();
});

app.whenReady().then(bootstrap).catch((err) => {
  console.error("启动失败：", err);
  dialog.showErrorBox("弹幕聚合后台启动失败", String((err && err.stack) || err));
  app.quit();
});
