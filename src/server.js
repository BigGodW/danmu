"use strict";

/**
 * 弹幕聚合后台（HTTP + WebSocket）。
 *
 * 职责：
 * 1. 接收外部转发过来的直播事件：POST /api/events
 * 2. 通过 WebSocket（/ws）把新事件实时推送给所有前端
 * 3. 提供房间管理 / 设置 / 导出 / 统计等 REST 接口
 * 4. 托管管理页（public/）与 Vue 聚合看板（web/dist/）
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { EventStore, PLATFORMS, buildOnlineUpdates } = require("./store");
const { PLATFORM_LABELS, EXPORT_KIND_LABELS } = require("./rooms");
const { resolvePlatform } = require("./platforms");
const { resolveResource } = require("./resources");
const { findCredentialsInDir, writeCredentialsFile, normalizeDir } = require("./credentials");
const exporter = require("./exporter");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** 后台模式可选值。 */
const BACKGROUND_MODES = ["minimize", "hide", "none"];

/**
 * 创建后台服务。
 *
 * @param {object} options
 * @param {EventStore} options.store 事件存储
 * @param {object} options.monitor 房间监控编排
 * @param {object} options.config 配置容器
 * @param {object} options.forwarder 当前转发器（可为 null）
 * @param {Function} options.onForwardConfigChange 配置变化回调
 * @param {string} options.publicDir 管理页目录
 * @param {string} options.webDist Vue 看板构建产物目录
 */
function createServer(options = {}) {
  const store = options.store || new EventStore();
  const monitor = options.monitor;
  const config = options.config;
  const publicDir = options.publicDir || resolveResource("public");
  const webDist = options.webDist || resolveResource("web", "dist");

  /** @type {Set<import('ws').WebSocket>} */
  const clients = new Set();

  const wss = new WebSocketServer({ noServer: true, path: "/ws" });

  /** 给所有前端广播一条消息。 */
  function broadcast(message) {
    const payload = JSON.stringify(message);
    for (const client of clients) {
      if (client.readyState === 1 /* OPEN */) {
        try {
          client.send(payload);
        } catch {
          /* 单个客户端失败不影响其它客户端 */
        }
      }
    }
  }

  /** 处理一条（批）事件：入存储 + 广播。 */
  function ingest(list) {
    const accepted = store.pushMany(list);
    if (!accepted.length) return accepted;
    const stats = store.stats();
    // 在线人数随本批事件即时下发；前端只保留当前值
    const onlineUpdates = buildOnlineUpdates(accepted);
    broadcast({ type: "event", events: accepted, stats, onlineUpdates });
    return accepted;
  }

  wss.on("connection", (socket) => {
    clients.add(socket);
    console.log(`[ws] 前端已连接，当前连接数 ${clients.size}`);

    // 连上先补一份历史与统计，避免刷新页面后一片空白；
    // 在线人数一并补发，刷新后不必等下一次人数上报才显示数字
    send(socket, {
      type: "history",
      events: store.history(200),
      stats: store.stats(),
      onlineUpdates: store.onlineUpdates(),
    });

    socket.on("close", () => {
      clients.delete(socket);
      console.log(`[ws] 前端断开，当前连接数 ${clients.size}`);
    });

    socket.on("error", () => {
      clients.delete(socket);
    });

    socket.on("message", (raw) => {
      let msg = null;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg && msg.type === "clear") {
        store.clear();
        broadcast({ type: "cleared", stats: store.stats() });
      }
    });
  });

  function send(socket, message) {
    if (socket.readyState === 1) {
      try {
        socket.send(JSON.stringify(message));
      } catch {
        /* 忽略发送失败 */
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* HTTP 工具                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * 判断某个 Origin 是否允许跨域访问。
   *
   * **为什么要收紧**：服务默认监听在本机，一旦打包成常驻 app，任何网页都能通过
   * ``fetch("http://127.0.0.1:8787/api/rooms", {method:"POST"})`` 往里加房间、
   * 启动抓取、读取弹幕数据——这是实打实的本机接口注入。
   *
   * 放行的范围：
   * - **无 Origin**：命令行 / 服务端转发器（``POST /api/events``）等非浏览器调用；
   * - **同源**：管理页自己（``http://127.0.0.1:8787``）与看板；
   * - **本机地址**：``localhost`` / ``127.0.0.1`` / ``[::1]`` 的任意端口，
   *   方便用别的端口打开管理页调试。
   *
   * 其余一律拒绝。
   *
   * @param {object} req 请求对象（取 Origin 与 Host）
   * @returns {boolean} 是否允许
   */
  function isOriginAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // 非浏览器调用（curl / 转发器）
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname.toLowerCase();
    // 本机地址：任意端口都放行
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1") {
      return true;
    }
    // 同源：由 Host 头比对
    const host = String(req.headers.host || "");
    return Boolean(host) && parsed.host === host;
  }

  /**
   * 生成 CORS 响应头。
   *
   * 同源 / 本机来源不回显 Origin（浏览器本就允许）；跨域来源不给放行标记。
   *
   * @param {object} req 请求对象（取 Origin 与 Host）
   * @returns {object} 额外的响应头
   */
  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (!origin) return {}; // 非浏览器调用，不需要 CORS 头
    if (!isOriginAllowed(req)) return {};
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }

  function json(res, status, body, req) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      ...(req ? corsHeaders(req) : {}),
    });
    res.end(text);
  }

  function readBody(req, limitBytes = 4 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > limitBytes) {
          reject(new Error("payload too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
      req.on("error", reject);
    });
  }

  async function readJson(req) {
    const raw = await readBody(req);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return null;
    }
  }

  /** 静态文件托管：命中文件则返回，否则回落到 index.html（SPA 路由）。 */
  function serveFile(res, filePath, cacheSeconds = 3600) {
    const ext = path.extname(filePath).toLowerCase();
    const body = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": ext === ".html" ? "no-cache" : `public, max-age=${cacheSeconds}`,
    });
    res.end(body);
  }

  function serveStatic(res, baseDir, urlPath) {
    if (!baseDir || !fs.existsSync(baseDir)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("前端尚未构建。\n请在 web/ 目录执行：npm install && npm run build");
      return;
    }
    let filePath = path.join(baseDir, urlPath);
    // 防目录穿越
    if (!path.resolve(filePath).startsWith(path.resolve(baseDir))) {
      res.writeHead(403).end("forbidden");
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(baseDir, "index.html");
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    serveFile(res, filePath);
  }

  /* ------------------------------------------------------------------ */
  /* REST 路由                                                           */
  /* ------------------------------------------------------------------ */

  const routes = {
    /** 健康检查 */
    "GET /api/health": async () => ({
      ok: true,
      clients: clients.size,
      uptime: Math.round(process.uptime()),
      historyLimit: store.limit,
      runningRooms: monitor ? monitor.runningCount() : 0,
      node: process.version,
    }),

    /** 平台元信息 */
    "GET /api/platforms": async () => ({
      ok: true,
      platforms: Object.entries(PLATFORMS).map(([key, meta]) => ({
        platform: key,
        label: meta.label,
        color: meta.color,
      })),
      kinds: EXPORT_KIND_LABELS,
    }),

    /** 统计 */
    "GET /api/stats": async () => ({ ok: true, stats: store.stats() }),

    /** 历史事件 */
    "GET /api/events": async (req, res, url) => ({
      ok: true,
      events: store.history(url.searchParams.get("limit") || 200),
    }),

    /** 外部推送事件 */
    "POST /api/events": async (req) => {
      const parsed = await readJson(req);
      if (parsed === null) return { ok: false, error: "invalid json" };
      // 支持单条、数组、以及 {events: [...]} 三种形态
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.events)
          ? parsed.events
          : [parsed];
      const accepted = ingest(list.filter((item) => item && typeof item === "object"));
      return { ok: true, accepted: accepted.length, stats: store.stats() };
    },

    /** 清空 */
    "POST /api/clear": async () => {
      store.clear();
      broadcast({ type: "cleared", stats: store.stats() });
      return { ok: true, stats: store.stats() };
    },

    /** 清空（看板用的是 DELETE） */
    "DELETE /api/clear": async () => {
      store.clear();
      broadcast({ type: "cleared", stats: store.stats() });
      return { ok: true, stats: store.stats() };
    },

    /** 房间列表（结构与管理页渲染逻辑一致） */
    "GET /api/rooms": async () => {
      const items = monitor ? monitor.listRooms() : [];
      const states = monitor ? monitor.state() : [];
      const stateMap = new Map(states.map((s) => [`${s.platform}|${s.room}`, s]));
      const rooms = items.map((item) => {
        const state = stateMap.get(item.key()) || {};
        return {
          platform: item.platform,
          room: item.room,
          note: item.note,
          label: item.label(),
          running: Boolean(state.running),
          error: state.error || "",
          event_count: state.eventCount || 0,
          enabled: item.enabled !== false,
        };
      });
      return {
        ok: true,
        rooms,
        running: monitor ? monitor.runningCount() : 0,
        platforms: Object.values(PLATFORM_LABELS),
        total: store.total,
      };
    },

    /** 新增房间 */
    "POST /api/rooms": async (req) => {
      const body = (await readJson(req)) || {};
      return monitor.addRoom(body.platform, body.room, body.note);
    },

    /** 修改房间（支持改平台 / 改房间号 / 改备注 / 改启用状态） */
    "PATCH /api/rooms": async (req) => {
      const body = (await readJson(req)) || {};
      const patch = body.patch && typeof body.patch === "object" ? body.patch : body;
      const from = body.platform;
      const room = body.room;
      const targetPlatform = patch.platform ? resolvePlatform(patch.platform) : null;
      if (patch.platform && !targetPlatform) {
        return { ok: false, error: `未知平台：${patch.platform}` };
      }
      const current = resolvePlatform(from);
      if (!current) return { ok: false, error: `未知平台：${from}` };

      // 换平台：先停掉旧抓取，再删除旧项并新增
      if (targetPlatform && targetPlatform !== current) {
        const removed = monitor.removeRoom(current, room);
        if (!removed.ok) return removed;
        const added = monitor.addRoom(targetPlatform, patch.room || room, patch.note || "");
        if (!added.ok) return added;
        return { ok: true, rooms: added.rooms, room: { platform: targetPlatform, room: patch.room || room } };
      }
      return monitor.updateRoom(current, room, patch);
    },

    /** 删除房间 */
    "DELETE /api/rooms": async (req, res, url) =>
      monitor.removeRoom(url.searchParams.get("platform"), url.searchParams.get("room")),

    /** 启动房间 */
    "POST /api/rooms/start": async (req) => {
      const body = (await readJson(req)) || {};
      return monitor.startRoom(body.platform, body.room);
    },

    /** 停止房间 */
    "POST /api/rooms/stop": async (req) => {
      const body = (await readJson(req)) || {};
      return monitor.stopRoom(body.platform, body.room);
    },

    /** 启动全部 */
    "POST /api/rooms/start-all": async () => monitor.startAll(),

    /** 停止全部 */
    "POST /api/rooms/stop-all": async () => monitor.stopAll(),

    /** 运行状态 */
    "GET /api/state": async () => ({ ok: true, states: monitor ? monitor.state() : [] }),

    /** 读取设置 */
    "GET /api/settings": async () => {
      const forwarder = options.getForwarder ? options.getForwarder() : null;
      const mode = String(config.get("wechat.background_mode") || "minimize").toLowerCase();
      return {
        ok: true,
        config: config.data,
        forward: {
          enabled: Boolean(config.get("forward.enabled")),
          url: String(config.get("forward.url") || ""),
          timeout: Number(config.get("forward.timeout") || 3),
          active: Boolean(forwarder),
          stats: forwarder
            ? forwarder.stats()
            : { sent: 0, failed: 0, dropped: 0, purged: 0, queued: 0 },
        },
        background_mode: {
          mode: BACKGROUND_MODES.includes(mode) ? mode : "minimize",
          options: BACKGROUND_MODES,
        },
        platforms: PLATFORM_LABELS,
      };
    },

    /** 保存设置 */
    "PUT /api/settings": async (req) => {
      const body = (await readJson(req)) || {};
      let warning = "";

      if (body.forward && typeof body.forward === "object") {
        const enabled = Boolean(body.forward.enabled);
        const url = String(body.forward.url || "").trim();
        if (enabled && !url) return { ok: false, error: "后台地址不能为空" };
        let timeout = Number(body.forward.timeout);
        if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 300) timeout = 3;
        config.set("forward.enabled", enabled);
        config.set("forward.url", url || "http://127.0.0.1:8787/api/events");
        config.set("forward.timeout", timeout);
        if (body.forward.min_interval !== undefined) {
          const minInterval = Number(body.forward.min_interval) || 0;
          config.set("forward.min_interval", minInterval);
        }
      }

      if (body.background_mode !== undefined) {
        let mode = String(body.background_mode || "").trim().toLowerCase();
        if (mode === "off" || mode === "false") mode = "none";
        if (!BACKGROUND_MODES.includes(mode)) return { ok: false, error: "未知后台模式" };
        config.set("wechat.background_mode", mode);
      }

      // 平台级配置（cookie 等）：只允许已知平台节
      if (body.platforms && typeof body.platforms === "object") {
        for (const [key, value] of Object.entries(body.platforms)) {
          if (!resolvePlatform(key)) continue;
          if (!value || typeof value !== "object") continue;
          config.merge({ [key]: value });
        }
      }

      try {
        config.save();
      } catch (err) {
        warning = `设置已生效，但写入配置失败：${err.message}`;
      }
      if (options.onForwardConfigChange) options.onForwardConfigChange();
      const result = { ok: true };
      if (warning) result.warning = warning;
      return result;
    },

    /**
     * 从指定目录导入快手登录凭据。
     *
     * **背景**：打包版与源码版的数据目录是分开的（源码用项目根目录，
     * 打包后用 ``userData/data``）。源码版扫码登录得到的 cookie / kww
     * 不会自动出现在打包版里，而快手弹幕**必须**登录才能抓
     * （匿名请求 ``websocketinfo`` 恒返回 ``result=2``），
     * 于是表现为「exe 版获取失败，npm start 正常」。
     *
     * 这个接口让用户直接指定源码目录完成一次性导入。
     */
    "POST /api/kuaishou/import-credentials": async (req) => {
      const body = (await readJson(req)) || {};
      const dir = normalizeDir(body.dir);
      if (!dir) return { ok: false, error: "请指定源码项目目录" };

      const imported = findCredentialsInDir(dir);
      if (!imported) {
        return {
          ok: false,
          error: `在 ${dir} 里没找到可用的快手凭据（需要 cookie 与 kww）`,
        };
      }

      config.set("kuaishou.cookie", imported.cookie);
      config.set("kuaishou.kww", imported.kww);
      if (imported.user_agent) config.set("kuaishou.room_user_agent", imported.user_agent);

      // 凭据文件也写一份，保证下次启动直接可用
      const credsFile = config.get("kuaishou.creds_file");
      if (credsFile) writeCredentialsFile(credsFile, imported);

      try {
        config.save();
      } catch (err) {
        return { ok: false, error: `凭据已导入，但写入配置失败：${err.message}` };
      }
      console.log(`[api] 已从 ${imported.source} 导入快手登录凭据`);
      return { ok: true, source: imported.source };
    },

    /** 导出（下载） */
    "GET /api/export": async (req, res, url) => {
      const platforms = url.searchParams.get("platforms") || "";
      const kinds = url.searchParams.get("kinds") || "";
      const format = (url.searchParams.get("format") || "csv").toLowerCase();
      const limit = Number(url.searchParams.get("limit") || 0) || 0;
      const events = store.filter({ platforms, kinds }, limit);
      const rendered = exporter.render(events, { format });
      const filename = url.searchParams.get("filename") || rendered.filename;
      res.writeHead(200, {
        "Content-Type": rendered.contentType,
        "Content-Length": Buffer.byteLength(rendered.body),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        ...corsHeaders(req),
      });
      res.end(rendered.body);
      return null; // 已自行响应
    },

    /** 导出预览：返回匹配条数（不下载文件） */
    "GET /api/export/preview": async (req, res, url) => {
      const platforms = url.searchParams.get("platforms") || "";
      const kinds = url.searchParams.get("kinds") || "";
      const matched = store.filter({ platforms, kinds }, 0);
      return {
        ok: true,
        matched: matched.length,
        total: store.total,
        buffered: store.events.length,
        limit: store.limit,
      };
    },

    /** 导出（写入服务端指定路径） */
    "POST /api/export/save": async (req) => {
      const body = (await readJson(req)) || {};
      const events = store.filter(
        { platforms: body.platforms, kinds: body.kinds },
        Number(body.limit) || 0,
      );
      return exporter.writeToFile(body.path, events, { format: body.format });
    },
  };

  /* ------------------------------------------------------------------ */
  /* 服务器                                                             */
  /* ------------------------------------------------------------------ */

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const route = url.pathname;

    // 预检：只对放行的来源回应，来源不可信时浏览器自己就会拦掉
    if (req.method === "OPTIONS") {
      const headers = {
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "600",
        ...corsHeaders(req),
      };
      res.writeHead(204, headers);
      res.end();
      return;
    }

    try {
      const key = `${req.method} ${route}`;
      const handler = routes[key];
      if (handler) {
        const result = await handler(req, res, url);
        if (result !== null && !res.headersSent) json(res, 200, result, req);
        return;
      }

      if (route.startsWith("/api/")) {
        json(res, 404, { ok: false, error: "not found" }, req);
        return;
      }

      // 页面路由
      if (route === "/" || route === "/index.html") {
        serveStatic(res, publicDir, "index.html");
        return;
      }
      if (route === "/dashboard" || route.startsWith("/dashboard/")) {
        const rest = route.slice("/dashboard".length) || "/index.html";
        serveStatic(res, webDist, rest === "/" ? "/index.html" : rest);
        return;
      }
      serveStatic(res, publicDir, route);
    } catch (err) {
      if (!res.headersSent) {
        json(res, 500, { ok: false, error: String((err && err.message) || err) }, req);
      } else {
        res.end();
      }
    }
  });

  // WebSocket 走 upgrade 事件手动接管，避免与 HTTP 路由冲突
  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  return {
    server,
    wss,
    clients,
    broadcast,
    ingest,
    store,
    listen(port, host) {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => {
        for (const client of clients) {
          try {
            client.close();
          } catch {
            /* 忽略 */
          }
        }
        clients.clear();
        wss.close(() => server.close(() => resolve()));
        setTimeout(resolve, 1000);
      });
    },
  };
}

module.exports = { createServer, BACKGROUND_MODES };
