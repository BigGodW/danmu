import { ref, computed, onMounted, onUnmounted } from 'vue'
import { PLATFORM_ORDER, platformInfo } from './platforms'

/**
 * 与 Node 后台的实时连接。
 *
 * - 连接 WebSocket /ws，接收 event / history / cleared 三类消息；
 * - 断线后自动重连（指数退避，上限 10 秒）；
 * - 维护事件列表与各平台计数，供页面渲染；
 * - 在线人数只取后端实时下发的 onlineUpdates（事件广播与历史补发都会带），
 *   不从统计缓存恢复。
 */
/** 前端保留上限：数组按倒序存放（最新在前），超出后丢弃最旧的历史。 */
const MAX_EVENTS = 2000

export function useDanmaku () {
  const events = ref([])
  const connected = ref(false)
  const total = ref(0)
  const platforms = ref([])
  /** 当前各直播间在线人数：仅来自实时推送，断线/清空即丢弃。 */
  const onlineRooms = ref({})
  const lastError = ref('')

  let socket = null
  let retry = 0
  let timer = null
  let manualClose = false

  /** 各平台计数（含平台配色、在线人数与按类型细分）。 */
  const platformStats = computed(() => {
    const map = new Map()
    for (const p of platforms.value) {
      map.set(p.platform, { ...p })
    }
    // 保证已登记的平台即使暂时没有事件也排在前面
    const known = PLATFORM_ORDER.filter((name) => map.has(name)).map((name) => map.get(name))
    const others = platforms.value.filter((p) => !PLATFORM_ORDER.includes(p.platform))
    return [...known, ...others]
  })

  /** 某平台当前仍有效的房间在线值（内存态，不持久化）。 */
  function liveRoomsOf (platform) {
    const prefix = `${platform}|`
    return Object.entries(onlineRooms.value)
      .filter(([key]) => key.startsWith(prefix))
      .map(([, info]) => ({ ...info }))
      .sort((a, b) => b.online - a.online)
  }

  /** 后端一收到人数上报就推送过来，前端立刻覆盖对应房间的当前值。 */
  function applyOnlineUpdates (list) {
    if (!Array.isArray(list)) return
    for (const update of list) {
      const platform = update && update.platform
      if (!platform) continue
      const online = Number(update.online)
      if (!Number.isFinite(online)) continue
      const key = `${platform}|${update.room || ''}`
      if (online <= 0) {
        // 后台告知该房间已没有在线人数（停止监听 / 主播下播）：移除这个房间
        delete onlineRooms.value[key]
        continue
      }
      onlineRooms.value[key] = {
        room: update.room || '',
        online,
        updatedAt: update.updatedAt || Date.now()
      }
    }
  }

  /** 重连/清空时丢弃本地人数，等后端下一次实时上报再显示。 */
  function resetOnlineRooms () {
    onlineRooms.value = {}
  }

  /**
   * 只显示「监听到的平台」——有事件流进来的才建标签。
   *
   * 标签上的在线人数不取 stats 里的缓存值，而是用实时收到的房间值汇总：
   * 后端还没推来人数时就显示 0，等收到再刷新。
   */
  const activePlatforms = computed(() =>
    platformStats.value
      .filter((p) => p.count > 0)
      .map((p) => {
        const rooms = liveRoomsOf(p.platform)
        return {
          ...p,
          online: rooms.reduce((sum, room) => sum + room.online, 0),
          onlineRooms: rooms
        }
      })
  )

  function applyStats (stats) {
    if (!stats) return
    total.value = stats.total || 0
    platforms.value = stats.platforms || []
  }

  /**
   * 新弹幕入队：数据数组保持倒序（下标 0 = 最新）。
   * 后台推来的批次是时间正序，先翻转再 unshift，保证批次内部顺序不乱。
   */
  function pushEvents (list) {
    if (!Array.isArray(list) || !list.length) return
    const merged = list.slice().reverse().concat(events.value)
    // 避免长时间挂机内存膨胀：超出上限时丢掉最旧的历史（数组尾部）
    events.value = merged.length > MAX_EVENTS ? merged.slice(0, MAX_EVENTS) : merged
  }

  function connect () {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${location.host}/ws`
    lastError.value = ''
    try {
      socket = new WebSocket(url)
    } catch (err) {
      lastError.value = String(err && err.message ? err.message : err)
      scheduleReconnect()
      return
    }

    socket.onopen = () => {
      connected.value = true
      retry = 0
    }

    socket.onmessage = (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.data)
      } catch {
        return
      }
      if (msg.type === 'event') {
        applyOnlineUpdates(msg.onlineUpdates)
        pushEvents(msg.events)
        applyStats(msg.stats)
      } else if (msg.type === 'history') {
        // 历史同样按倒序存放；渲染时再翻回时间正序，最新一条落在页面底部
        events.value = Array.isArray(msg.events)
          ? msg.events.slice().reverse().slice(0, MAX_EVENTS)
          : []
        resetOnlineRooms()
        // 后端会随历史补发一份当前在线人数，刷新后立刻有数字
        applyOnlineUpdates(msg.onlineUpdates)
        applyStats(msg.stats)
      } else if (msg.type === 'cleared') {
        events.value = []
        resetOnlineRooms()
        applyStats(msg.stats)
      }
    }

    socket.onclose = () => {
      connected.value = false
      socket = null
      if (!manualClose) scheduleReconnect()
    }

    socket.onerror = () => {
      // onclose 紧随其后，重连逻辑统一在那里处理
      lastError.value = '连接中断'
    }
  }

  function scheduleReconnect () {
    if (timer) return
    retry += 1
    const delay = Math.min(1000 * 2 ** (retry - 1), 10000)
    timer = setTimeout(() => {
      timer = null
      connect()
    }, delay)
  }

  /** 清空后台缓冲。 */
  async function clearAll () {
    try {
      await fetch('/api/clear', { method: 'DELETE' })
    } catch {
      /* 后台不可达时本地也清掉，页面体验保持一致 */
    }
    events.value = []
  }

  onMounted(connect)

  onUnmounted(() => {
    manualClose = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (socket) {
      socket.close()
      socket = null
    }
  })

  return {
    events,
    connected,
    total,
    platforms,
    platformStats,
    activePlatforms,
    lastError,
    clearAll,
    reconnect: connect
  }
}
