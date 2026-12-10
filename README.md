# node-danmu · 多平台直播弹幕聚合（Node.js 版）


**三个平台抓取器、房间管理、配置与转发、筛选导出、管理页、聚合看板**全部在 Node 里实现，


| 平台 | 通道 | 能力 |
| --- | --- | --- |
| 抖音 | WebSocket（protobuf） | 弹幕 / 礼物 / 点赞 / 进场 / 关注 / 等级 / 统计 |
| 快手 | WebSocket（protobuf） | 弹幕 / 礼物 / 点赞 / 统计（需登录态） |
| 视频号 | Playwright 旁听直播后台长轮询 | 弹幕 / 礼物 / 点赞 / 进场 / 等级 |

## 快速开始

```bash
cd E:\直播弹幕项目\node-danmu
npm install          # 若已装过浏览器，跳过下载：PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install
npm start
```

启动后打开：

- **管理页** http://localhost:8787/ —— 房间增删改查、启停抓取、设置、筛选导出
- **聚合看板** http://localhost:8787/dashboard/ —— Vue 3 实时弹幕大屏（平台标签、过滤、滚动跟随）

首次启动会自动生成 `config.json` 与 `rooms.json`，房间在管理页里添加即可。

## 常用命令

```bash
npm start              # 启动后台
npm run dev            # 带 --watch 的开发模式
npm test               # 单元测试（60 项）
npm run test:browser   # 浏览器冒烟测试（真实 Chromium 跑一遍完整链路）
npm run build:web      # 重新构建 Vue 看板
npm run electron       # Electron 开发模式（不打包，直接起窗口）
```

## 打包成独立 app

用 Electron 打包，产出安装包与免安装便携版。

```bash
npm run build        # → dist/弹幕聚合后台-1.0.0-x64.exe（NSIS 安装包）
                     # → dist/弹幕聚合后台-1.0.0-便携版.exe（免安装）
npm run build:dir    # 只产出解包目录 dist/win-unpacked/（验证用，不生成安装包）
```

产物说明：

- **NSIS 安装包**：可改安装目录、创建桌面与开始菜单快捷方式。
- **便携版**：单文件 exe，解压即用，适合放 U 盘。
- 两者都**不含 Playwright 自带的 Chromium**（700+ MB），改用系统浏览器。

### 打包后的几个关键差异

| 项 | 源码运行 | 打包后 |
| --- | --- | --- |
| 数据目录 | 项目根目录 | `%APPDATA%\弹幕聚合后台\data`（可写，装到 Program Files 也没问题） |
| 静态资源 | 直接读文件 | 在 `app.asar` 里，`public/`、`web/dist/` 由 `src/resources.js` 解析 |
| 浏览器 | Playwright 自带 Chromium 优先 | **系统 Edge 优先**，其次 Chrome（都不在则提示装 Chromium） |
| 端口 | 固定 8787 | 8787 被占用时自动顺延，最多试 50 个 |

浏览器回退顺序是 **Edge → Chrome**，不能反：本机实测 Edge 可用而 Chrome 未安装。
`src/platforms/browser.js` 的 `resolveBrowserChannels()` 负责挑选：
检测到 Playwright 自带 Chromium 就用自带的，否则依次尝试系统浏览器。

### 打包注意事项

- **网络**：直连 GitHub Releases 只有 ~50 KB/s，electron 与 winCodeSign / nsis 都会超时。
  `.npmrc` 里已配置 npmmirror 镜像（~12 MB/s）；删掉那两行可切回官方源。
- **`asarUnpack`**：`src/platforms/window.ps1` 要交给 PowerShell 执行、`src/platforms/proto/**`
  要给 protobufjs 读，都必须解包成真实文件，不能留在 asar 里。
- **`npmRebuild: false`**：本项目没有原生模块，不需要重建。
- 图标由 `node tools/make-icon.js` 生成到 `build/icon.ico`（改图标后重新跑一次）。

### 诊断脚本（快手）

抓不到数据时按顺序用这几个脚本定位问题：

```bash
node tools/kuaishou-debug.js <房间号>   # 逐段诊断：liveStreamId → feed → token → WS 收帧
node tools/kuaishou-rooms.js [个数]      # 列出在播房间，标出哪些能拉到评论
node tools/kuaishou-probe.js <房间号>   # 探针：对比 Node 侧与浏览器页面的请求差异
node tools/kuaishou-e2e.js <房间号> [端口] [秒数]   # 端到端：验证事件是否流入服务
```

## 目录结构

```
node-danmu/
├── src/
│   ├── index.js            入口：纯 Node 模式（npm start）
│   ├── app.js              启动器：Node 与 Electron 共用同一套服务代码
│   ├── resources.js        打包后资源路径解析（app.asar / asar.unpacked）
│   ├── config.js           配置容器（点分读写、合并、持久化）
│   ├── rooms.js            房间列表读写
│   ├── store.js            事件存储（环形缓冲 + 平台计数 + 在线人数）
│   ├── server.js           HTTP + WebSocket + REST 接口
│   ├── monitor.js          房间监控编排（启停抓取器、跟踪状态）
│   ├── forwarder.js        外部转发（异步队列，失败不阻塞抓取）
│   ├── exporter.js         筛选导出（CSV / JSON，CSV 带 UTF-8 BOM）
│   ├── events.js           统一事件模型
│   └── platforms/
│       ├── index.js        平台注册表
│       ├── douyin.js       抖音抓取器
│       ├── douyin-sign.js  抖音签名（vm 跑混淆 JS + __ac_signature）
│       ├── kuaishou.js     快手抓取器
│       ├── kuaishou-login.js 快手扫码登录
│       ├── wechat.js       视频号抓取器
│       ├── browser.js      Playwright 会话封装
│       ├── window.js       窗口收起 / 恢复（CDP + PowerShell）
│       ├── protobuf.js     protobuf 协议加载
│       ├── js/             抖音签名脚本
│       └── proto/          快手 / 抖音协议定义
├── public/index.html       管理页（浏览器原生版）
├── electron/main.js        Electron 主进程（单实例、找端口、开窗口、退出清理）
├── web/                    Vue 3 聚合看板
├── tools/make-icon.js      生成打包图标 build/icon.ico
└── test/                   单元测试 + 浏览器冒烟测试
```

## REST 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/platforms` | 平台元信息 |
| GET | `/api/stats` | 统计（总条数 / 各平台 / 在线人数） |
| GET | `/api/events?limit=` | 历史事件 |
| POST | `/api/events` | **外部推送事件**（单条 / 数组 / `{events:[...]}`） |
| POST / DELETE | `/api/clear` | 清空 |
| GET | `/api/rooms` | 房间列表与运行状态 |
| POST | `/api/rooms` | 添加房间 `{platform, room, note}` |
| PATCH | `/api/rooms` | 修改房间 `{platform, room, patch}` |
| DELETE | `/api/rooms?platform=&room=` | 删除房间 |
| POST | `/api/rooms/start` `/stop` `/start-all` `/stop-all` | 启停抓取 |
| GET | `/api/state` | 全部房间运行状态 |
| GET / PUT | `/api/settings` | 读取 / 保存设置（转发、后台模式、平台凭据） |
| GET | `/api/export/preview?platforms=&kinds=` | 导出预览（匹配条数） |
| GET | `/api/export?platforms=&kinds=&format=csv\|json` | 导出下载 |
| POST | `/api/export/save` | 导出到服务端指定路径 |
| WS | `/ws` | 实时事件（`history` / `event` / `cleared`） |

## 平台说明

### 抖音

- 直接连 `webcast` 的 WebSocket，靠 `sign.js` 计算的 `signature` 通过握手。
- `a_bogus` / `__ac_signature` 在 Node 里用内置 `vm` 执行混淆脚本，**不需要任何原生依赖**。
- 弹幕协议用 `douyin.proto` 描述，由 protobufjs 在运行时解析。

### 快手

- **主通道是 WebSocket**（protobuf）：评论 / 礼物 / 点赞 / 观看人数都从它来。
  需要登录态——匿名请求 `websocketinfo` 恒返回 `result=2`，拿不到 token 就一条弹幕都没有。
- **HTTP feed 通道降级为辅助**：只用来补充在线人数与拉取间隔。
  实测（2026-12）**所有房间**（游戏 / 秀场）的 feed 响应里 `liveStreamFeeds` 都是空数组，
  早期版本注释里写的「游戏直播间不走 feed 通道」已不成立。
- 没有登录态时会自动拉起浏览器让你扫码；`kww` 风控签名头由浏览器现场生成。
- **务必遵守的风控铁律**（移植后原样保留）：
  - 扫码登录要用直播首页 `https://live.kuaishou.com/`，**不要**用直播间页——直播间页流量大，会触发「请求过快」连二维码都不下发；
  - 探测 `websocketinfo` 必须走 Node 侧 HTTP，**不要**用浏览器网络栈；
  - 探测要低频（登录期间每 8 秒一次）；
  - 导出的 cookie 必须先验证过（能换到 token）才采纳，验证不过只更新 `kww`、保留原 cookie。
- 服务端下发的字段名是 `websocketUrls`（小写 s）。
- **group 号陷阱**：服务端下发的地址形如 `wss://livejs-ws.kuaishou.cn/group4`，
  group 号**随房间变化**且与 `liveStreamId` 绑定。用错 group 会
  「握手成功、心跳正常、一条弹幕都不推」。因此：
  - 只使用服务端当次下发的地址，不用配置里的历史缓存；
  - 缓存的 `ws_token` / `ws_url` 连带记录 `ws_live_stream_id`，流不匹配就不回退；
  - 连接后 45 秒没收到任何推送帧就主动断开重连，让重新取到的地址有机会纠正。
- **WS 通道失效时的自动恢复**：
  | 失败原因 | 服务端返回 | 程序行为 |
  | --- | --- | --- |
  | 会话被拒 | `result=2` / `result=400002` | 提示「需要重新登录」，**自动拉起浏览器**走扫码流程；登录成功后自动重连 WS 通道 |
  | 网络异常 | 请求超时 / 连接失败 | 只提示会自动重试，**不会**弹浏览器打扰你 |

  登录在后台进行，不阻塞抓取；同一原因的提示 5 分钟内只出现一次，不会刷屏。
  设了 `kuaishou.browser_login=false` 时改为提示手动路径——把 cookie 与 kww 更新到
  `config.json` 的 `kuaishou` 节，程序会自动热重载并恢复。
- **常见现象对照**：
  | 现象 | 成因 | 应对 |
  | --- | --- | --- |
  | 提示「房间当前未开播」 | 主播没在播，房间页 SSR 里没有 `liveStream.id` | 换房间或等开播 |
  | 提示「无法获取弹幕」+ 需要重新登录 | 登录态失效（`result=2`） | 按提示重新扫码登录 |
  | 在线人数在更新但没有弹幕 | 只有 feed 通道可用（WS 未连通） | 看服务日志里 WS 通道的报错 |
  | 页面提示「请求过快」 | 快手对本机 IP / 会话风控降级 | 稍后重试或换网络环境 |

### 视频号

- 没有公开接口，改为**旁听视频号直播后台**的长轮询接口 `mmfinderassistant-bin/live/msg`。
- 必须扫码登录（有头模式），登录态保存在 `user_data_dir`，下次可直接复用。
- **登录成功的判据是「真的收到了直播间数据」**，不是 URL、也不是页面文案——未登录时页面会在
  `login.html` 与 `/platform/live/liveBuild` 之间反复重定向。
- 在线人数取 `curOnlineCount` / `liveInfo.onlineCnt`（旧字段名 `watchingCount` 仅作兼容）。

## 转发到其它后台

设置里打开「转发」，填入目标后台的 `POST /api/events` 地址即可；也可直接在 `config.json` 里写：

```json
"forward": {
  "enabled": true,
  "url": "https://example.com/api/events",
  "timeout": 3,
  "min_interval": 0
}
```

转发走异步队列，失败只计数不打断抓取，后台恢复后自动重连。
`status` / `system` / `error` 三类事件只用于本机排查，不会转发出去污染公开看板。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口（Electron 模式下被占用会自动顺延） |
| `HOST` | `0.0.0.0` | 监听地址（Electron 模式固定 `127.0.0.1`，仅本机可访问） |
| `MAX_EVENTS` | `10000` | 历史缓冲条数（导出依赖它） |
| `DATA_DIR` | 项目根目录 | 配置与房间文件所在目录（Electron 打包模式用 `%APPDATA%\弹幕聚合后台\data`） |

## 与 Python 版的差异

- **去掉了 tkinter 桌面 GUI**：Node 没有等价物，改为浏览器管理页（功能完整覆盖原 GUI 的
  房间管理、设置、转发、导出等能力）。
- **导出改用浏览器「另存为」**：`showSaveFilePicker()`（Edge / Chromium / WebView2 支持），
  不支持时回退为普通下载；也保留了服务端写盘接口 `POST /api/export/save`。
- **事件流改成 WebSocket 推送**：原来靠 500ms 轮询，现在是即时推送。
- **窗口收起改用 CDP + PowerShell**：CDP `Browser.setWindowBounds` 负责最小化，
  「彻底隐藏」用 Win32 `ShowWindow(SW_HIDE)`。
