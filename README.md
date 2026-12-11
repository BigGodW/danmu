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

### 看板的「实时在线人数」

平台标签上的在线人数来自后端**实时推送**的 `onlineUpdates`，两个来源都会推：

- 本机抓取到的事件（`src/app.js` 里的 `monitor.onEvent` → `server.broadcast`）；
- 外部转发进来的事件（`POST /api/events` → `src/server.js` 里的 `ingest`）。

两边共用 `src/store.js` 的 `buildOnlineUpdates()`：只要事件带 `online > 0`，
就会连同 `{platform, room, online, updatedAt}` 一起广播，前端按房间覆盖当前值，
平台标签显示的是该平台各房间人数之和。

前端连接时会先收到一份 `history`，其中带上了当前各房间的人数（只存在内存里，
后台重启即失效），所以**刷新页面后不用等下一次人数上报就有数字**；
`DELETE /api/clear` 会把人数一起清掉，等下一次人数上报再恢复。

房间被停止（手动点停止，或主播下播导致抓取结束）时，后台会清掉该房间的人数，
并广播一条 `online: 0` 的更新，前端据此把该房间从平台标签里移除——
避免看板一直显示「已经停掉的直播间还有几万人在线」。

## 常用命令

```bash
npm start              # 启动后台
npm run dev            # 带 --watch 的开发模式
npm test               # 单元测试（110 项）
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
| 数据目录 | 项目根目录 | `%APPDATA%\node-danmu\data`（可写，装到 Program Files 也没问题） |
| 静态资源 | 直接读文件 | 在 `app.asar` 里，`public/`、`web/dist/` 由 `src/resources.js` 解析 |
| 浏览器 | Playwright 自带 Chromium 优先 | **系统 Edge 优先**，其次 Chrome（都不在则提示装 Chromium） |
| 端口 | 固定 8787 | 8787 被占用时自动顺延，最多试 50 个 |

浏览器回退顺序是 **Edge → Chrome**，不能反：本机实测 Edge 可用而 Chrome 未安装。
`src/platforms/browser.js` 的 `resolveBrowserChannels()` 负责挑选：
检测到 Playwright 自带 Chromium 就用自带的，否则依次尝试系统浏览器。

#### ⚠️ 快手登录态每次都从浏览器现取（不落盘）

快手的弹幕**必须**登录才能抓（匿名请求 `websocketinfo` 恒返回 `result=2`）。
现在**每次启动快手房间都会拉起浏览器**，从会话里现取 cookie / kww，
只保存在抓取器实例的内存里：

- **不读取** `config.json` 的 `kuaishou.cookie` / `kww`，也不读 `ks_creds.json`；
- **不写入**这两个文件，`websocket token` 也只在内存里缓存；
- 启动时不再从源码目录 / exe 同级目录迁移旧凭据；
- 管理页不再提供「导入快手凭据」入口，后端也没有对应的导入接口——
  登录态只能由程序自己拉起浏览器获取。

**保留浏览器 profile**（源码版 `.ks_profile`，打包版 `%APPDATA%\node-danmu\data\.ks_profile`）：
每次启动房间都会拉起浏览器，先用 `websocketinfo` 判断登录态——已登录直接取凭据，
未登录才点「登录」弹出二维码等你扫码；**取到凭据后浏览器立即关闭**，不留常驻进程。
登录态由浏览器 profile 维持，下次启动通常能自动续用、无需重新扫码，
而不是靠落盘的 cookie 文件。
扫码时请点直播首页 `https://live.kuaishou.com/` 右上角的「登录」。

**`kww` 签名头必须取到**：它是 `window.kwpsec.getData()` 现场生成的风控头，
缺失时 `websocketinfo` 恒返回 `result=2`——表现就是「明明登录了却拿不到弹幕」。
`src/platforms/browser.js` 里所有 `page.evaluate()` 都必须传**函数**，
传字符串形式的 `"() => {...}"` 在本环境会返回 `undefined`，导致 kww 与 UA 都取不到。

注意 profile 是**独占**的：源码版与打包版不能同时运行，否则后启动的一方
会因 profile 被占用而打开浏览器失败。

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

### 诊断脚本（视频号）

```bash
node tools/wechat-latency.js [秒数]   # 延迟实测：端到端 / 队列等待 / 响应到达间隔
node tools/wechat-probe.js [秒数]     # 抓请求与响应，列出真实出现的消息类型与字段
```

两个脚本都复用 `src/platforms/wechat.js` 的抓取器本体，登录态与配置读 `config.json` 的 `wechat` 段；
需要先在有头浏览器里扫码登录一次。

配置里的浏览器 profile 正被运行中的实例占用时（Chromium 的用户目录是独占的），
可以复制一份 profile 用环境变量指过去，避免打断正在跑的实例：

```bash
WECHAT_USER_DATA_DIR=/tmp/wx-profile node tools/wechat-probe.js 60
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
- 每次启动房间都会拉起浏览器从会话现取登录态（沿用 profile，通常免扫码）；
  `kww` 风控签名头由浏览器现场生成，凭据只在内存里，不写配置文件。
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
  - 缓存的 `ws_token` / `ws_url` 只在本次运行内存里，连带记录 `ws_live_stream_id`，流不匹配就不回退；
  - 连接后 45 秒没收到任何推送帧就主动断开重连，让重新取到的地址有机会纠正。
- **WS 通道失效时的自动恢复**：
  | 失败原因 | 服务端返回 | 程序行为 |
  | --- | --- | --- |
  | 会话被拒 | `result=2` / `result=400002` | 提示「需要重新登录」，**自动拉起浏览器**走扫码流程；登录成功后自动重连 WS 通道 |
  | 网络异常 | 请求超时 / 连接失败 | 只提示会自动重试，**不会**弹浏览器打扰你 |

  登录在后台进行，不阻塞抓取；同一原因的提示 5 分钟内只出现一次，不会刷屏。
  设了 `kuaishou.browser_login=false` 时不再拉浏览器，会提示把该选项设为 `true`
  后重启房间（凭据已无法从配置文件手动导入）。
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

#### 延迟优化（弹幕秒级到达的关键）

早期实现用「每 300ms 轮询一次响应队列」，实测**弹幕排队等待中位 144ms、p90 2.3s、最大 8.7s**，
延迟主要来自客户端调度而不是网络（响应 body 读取中位仅 1ms）。现在改成：

- **响应到达即解析**：Playwright 的 `response` 回调里立刻 `response.json()`，解析好的
  载荷入队，不再等到主循环再去读 body（避免一个慢 body 堵住后面所有消息）。
- **事件驱动唤醒**：主循环 `await _waitForData()`，新数据入队时直接唤醒等待者，
  不再有 300ms 的固定空转。实测端到端（body 读完 → 事件派发）中位 **1ms**、最大 **1ms**。
- 非 200 的响应直接丢弃，不再读取 body。

剩余延迟来自服务端节奏本身：该接口不是严格长轮询，实测响应到达间隔中位 43ms、
p90 1051ms、最大 4.7s，这是延迟下限。

#### 协议字段（抓包实测 + 对齐 https://github.com/fire4nt/wxlivespy）

| 事件 | 来源字段 |
| --- | --- |
| 评论 | `msgList`，`type=1` |
| 进场 | `msgList`，`type=10005` |
| 礼物 / 连击礼物 / 点赞 / 等级提升 | `appMsgList`，`msgType=20009` / `20013` / `20006` / `20031` |
| 点赞播报 | `appMsgList`，`msgType=20122`，`payload.wording`（如「赞了直播100次」） |
| 位置分享 | `appMsgList`，`msgType=20035`，`payload.location`（`city` / `poiName`） |
| 分享给好友 | `appMsgList`，`msgType=20123`，`payload.friend_username` |
| 礼物名 | `payload.content`（另兜 `reward_product_name` 等字段） |
| 礼物金额 | `payload.reward_amount_in_wecoin` |
| 连击次数 | `payload.combo_product_count` |
| 等级变化 | `payload.from_level` / `payload.to_level` |
| 实时在线人数 | `data.curOnlineCount` / `liveInfo.onlineCnt`（取两者较大值） |
| 累计观看人数 | `data.curParticipantCount` |
| 点赞总数 | `data.curLikeCnt` / `liveInfo.likeCnt` |
| 开播状态 | `liveInfo.liveStatus`（1 直播中 / 2 已结束），仅在变化时上报 `status` 事件 |
| 累计打赏 | `liveInfo.rewardTotalAmountInWecoin`，仅在变化时上报 `stats` 事件 |
| 主播信息 | `liveInfo.nickname` / `headUrl` / `liveId` / `startTime` |

**在线人数要持续上报**：看板的在线人数是**实时推送**的，没有历史兜底，人数长时间不变时
新打开的看板会显示 0。所以这里是「人数变了立即上报 + 没变也每 30 秒重发一次」
（间隔可用 `wechat.online_report_interval` 配置，单位毫秒）。人数播报带
`extra.viewer_notice`，远端看板默认不在弹幕流里显示，只更新平台标签上的在线人数。

**不转发无关紧要的系统消息**：`status` / `system` / `error` 三类事件本来就不转发；
另外事件可以自带 `extra.forward_exclude = true` 标记「本机可见但不转发」——
视频号的「点赞总数」统计就是这样处理的，本机看板看得见，公开看板不会被它刷屏。

**未知类型不再静默丢弃**：遇到没处理过的 `msgList` / `appMsgList` 类型时，
会本机上报一条 `system` 事件（每种类型只报一次）说明类型号与字段摘要，
方便识别新协议；`system` 事件不参与转发。视频号的 `templateInfoList`
（运营通知、推广位、资源更新等）属于系统信息，不解析、不上报。

**用户身份关联**：视频号的用户有两个标识——跨场次稳定的 `decoded_openid`
（在 `clientMsgId` 里，形如 `..._o9hHn5apfw...`）和本场次的 `username`
（形如 `v8_0600...@flstranger`）。礼物、点赞、分享这类 `appMsgList` 消息
**只有** `username`，所以抓取器会缓存「`username` → `decoded_openid` / 昵称」的
对应关系，这些消息到达时反查，让礼物事件和评论事件指向同一个用户。
缓存按直播场次（`liveId`）隔离并限制在 5000 条以内。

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

**「停止监听」立即生效**：点了停止之后

- 抓取器不再派发任何事件（停止请求到达时正在解析的那几条也会被丢弃）；
- 转发队列里已排队的该房间消息会一起丢掉，不会再发到后台。

所以停止后服务器不会再收到这个房间的弹幕。丢弃条数记在 `GET /api/settings` 的
`forward.stats.purged` 里。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口（Electron 模式下被占用会自动顺延） |
| `HOST` | `0.0.0.0` | 监听地址（Electron 模式固定 `127.0.0.1`，仅本机可访问） |
| `MAX_EVENTS` | `10000` | 历史缓冲条数（导出依赖它） |
| `DATA_DIR` | 项目根目录 | 配置与房间文件所在目录（Electron 打包模式用 `%APPDATA%\node-danmu\data`） |

## 与 Python 版的差异

- **去掉了 tkinter 桌面 GUI**：Node 没有等价物，改为浏览器管理页（功能完整覆盖原 GUI 的
  房间管理、设置、转发、导出等能力）。
- **导出改用浏览器「另存为」**：`showSaveFilePicker()`（Edge / Chromium / WebView2 支持），
  不支持时回退为普通下载；也保留了服务端写盘接口 `POST /api/export/save`。
- **事件流改成 WebSocket 推送**：原来靠 500ms 轮询，现在是即时推送。
- **窗口收起改用 CDP + PowerShell**：CDP `Browser.setWindowBounds` 负责最小化，
  「彻底隐藏」用 Win32 `ShowWindow(SW_HIDE)`。
