/** 平台展示配置。与后端 server/src/store.js 的 PLATFORMS 保持一致。 */
export const PLATFORMS = {
  douyin: { label: '抖音', color: '#fe2c55', icon: 'douyin' },
  kuaishou: { label: '快手', color: '#ff7a00', icon: 'kuaishou' },
  wechat: { label: '视频号', color: '#07c160', icon: 'wechat' }
}

export const PLATFORM_ORDER = ['douyin', 'kuaishou', 'wechat']

/** 未知平台兜底，保证新平台接入时页面不会崩。 */
export function platformInfo (platform) {
  return PLATFORMS[platform] || { label: platform || '未知', color: '#8b949e', icon: 'unknown' }
}

/** 事件类型的中文标签与配色，与 Python 侧 KIND_LABELS 对齐。 */
export const KIND_LABELS = {
  chat: '聊天',
  gift: '礼物',
  like: '点赞',
  member: '进场',
  follow: '关注',
  levelup: '等级',
  stats: '统计',
  status: '状态',
  system: '系统',
  error: '错误'
}

export const KIND_ORDER = ['chat', 'gift', 'like', 'member', 'follow', 'levelup', 'stats', 'status', 'system', 'error']

/**
 * 看板不展示的「平台内部播报」类型。
 *
 * 这几类事件是抓取程序与平台协议产生的状态回执，不是真正的直播间互动内容：
 * - system：登录 / 扫码 / 风控 / 协议解码等提示；
 * - status：连接建立、开播状态等状态回执；
 * - stats：点赞总数、累计打赏、人数播报等统计回执。
 *
 * 它们只在控制台和管理页有意义（便于排查问题），在看板上会淹没真实弹幕。
 */
export const HIDDEN_KINDS = ['system', 'status', 'stats']

/** 看板上可展示 / 可筛选的事件类型（KIND_ORDER 去掉 HIDDEN_KINDS）。 */
export const VISIBLE_KIND_ORDER = KIND_ORDER.filter((k) => !HIDDEN_KINDS.includes(k))

export function kindLabel (kind) {
  return KIND_LABELS[kind] || kind
}

/**
 * 把事件格式化成展示文案。
 *
 * 逻辑与 Python 侧 ConsolePrinter.format_content 一致，保证
 * 命令行输出与页面展示是同一套话术。
 *
 * 注意：这里的文案**自带昵称**（如「张三：你好」），是给控制台/整行
 * 展示用的。页面卡片把昵称单独渲染成彩色的一行（见 :func:`formatBody`
 * 与 :func:`nickColor`），两者不要同时用，否则昵称会显示两次。
 */
export function formatContent (event) {
  const nickname = event.nickname || ''
  switch (event.kind) {
    case 'chat':
      return nickname ? `${nickname}：${event.content || ''}` : (event.content || '')
    case 'gift': {
      const name = event.gift_name || '礼物'
      const count = event.gift_count || 0
      let text = count > 0 ? `${nickname} 送出了 ${name} x${count}` : `${nickname} 送出了 ${name}`
      if (event.gift_value) text += `（${event.gift_value}）`
      return text
    }
    case 'like': {
      const total = event.extra && event.extra.like_total
      return `${nickname} 点了 ${event.count || 1} 个赞${total ? `（累计 ${total}）` : ''}`
    }
    case 'member':
      return `${nickname} 进入了直播间`
    case 'follow':
      return `${nickname} 关注了主播`
    case 'levelup': {
      const from = event.extra && event.extra.from_level
      const to = event.extra && event.extra.to_level
      return `${nickname} 等级提升 ${from ?? '?'} -> ${to ?? '?'}`
    }
    default:
      return event.content || nickname
  }
}

/**
 * 只取事件的「正文」，**不含昵称**。
 *
 * 页面卡片把昵称单独渲染成彩色的一行，正文放这里，两者拼起来就是
 * 「昵称：内容」那种直播间的弹幕样式。昵称由 :func:`nickColor` 上色。
 */
export function formatBody (event) {
  switch (event.kind) {
    case 'chat':
      return event.content || ''
    case 'gift': {
      const name = event.gift_name || '礼物'
      const count = event.gift_count || 0
      let text = count > 0 ? `送出了 ${name} x${count}` : `送出了 ${name}`
      if (event.gift_value) text += `（${event.gift_value}）`
      return text
    }
    case 'like': {
      const total = event.extra && event.extra.like_total
      return `点了 ${event.count || 1} 个赞${total ? `（累计 ${total}）` : ''}`
    }
    case 'member':
      return '进入了直播间'
    case 'follow':
      return '关注了主播'
    case 'levelup': {
      const from = event.extra && event.extra.from_level
      const to = event.extra && event.extra.to_level
      return `等级提升 ${from ?? '?'} -> ${to ?? '?'}`
    }
    default:
      return event.content || ''
  }
}

/**
 * 昵称配色池。
 *
 * 真实直播间的昵称是每个用户自己取的、带各色五花八门的颜色；这里按
 * 昵称做哈希取一个稳定颜色——同一个人每次进来颜色一致，不同的人
 * 颜色不同，视觉上接近真实弹幕。
 */
const NICK_COLORS = [
  '#ff8fa3', '#7fd1ff', '#ffd479', '#9ee493', '#c4a7ff',
  '#ff9f6e', '#6fe0d0', '#f78fb3', '#8fb8ff', '#e2d06a'
]

/** 按昵称生成稳定的颜色；没有昵称时返回中性色。 */
export function nickColor (nickname) {
  const name = String(nickname || '')
  if (!name) return 'var(--text-dim)'
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  return NICK_COLORS[hash % NICK_COLORS.length]
}

/** 时间戳 -> HH:MM:SS。 */
export function formatTime (timestamp) {
  const d = new Date(timestamp * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 事件类型对应的 emoji 标识，用于卡片左侧图标。 */
export const KIND_ICONS = {
  chat: '💬',
  gift: '🎁',
  like: '👍',
  member: '👋',
  follow: '⭐',
  levelup: '🏆',
  stats: '📊',
  status: '🔔',
  system: '📢',
  error: '⚠️'
}

export function kindIcon (kind) {
  return KIND_ICONS[kind] || '•'
}
