<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { useDanmaku } from './useDanmaku'
import { useSettings } from './useSettings'
import { useAutoScroll } from './useAutoScroll'
import {
  PLATFORM_ORDER,
  platformInfo,
  KIND_LABELS,
  kindIcon,
  formatBody,
  nickColor,
  formatTime
} from './platforms'

const { events, connected, activePlatforms, clearAll } = useDanmaku()
const { settings, passes, reset, activeFilterCount, platformAllowed } = useSettings()
const { states: scrollStates, register, onScroll, scrollToBottom, notify } = useAutoScroll(
  () => settings.value.autoScrollThreshold
)

/** 视图模式：聚合流（全部混排） / 多栏同看（按平台分栏） */
const viewMode = ref('aggregate')
const showSettings = ref(false)
/** 聚合流里当前只看某个平台；null = 全部平台 */
const focusPlatform = ref(null)

/**
 * 过滤后的事件流（渲染顺序）。
 * `events` 按倒序存放（下标 0 = 最新），这里翻回时间正序：
 * **数组末尾 = 最新 = 页面底部**，新弹幕从底部加入，向上滚动看历史。
 */
const visibleEvents = computed(() => events.value.filter(passes).reverse())

/**
 * 聚合流：若聚焦某平台则只留该平台。
 * visibleEvents 已是时间正序，末尾即最新、对应页面底部。
 */
const aggregateEvents = computed(() => {
  const list = focusPlatform.value
    ? visibleEvents.value.filter((e) => e.platform === focusPlatform.value)
    : visibleEvents.value
  return list.slice()
})

/** 多栏同看：按平台分组，只包含监听到的平台。 */
const columns = computed(() => {
  const groups = new Map()
  for (const event of visibleEvents.value) {
    if (!groups.has(event.platform)) groups.set(event.platform, [])
    groups.get(event.platform).push(event)
  }
  const order = PLATFORM_ORDER.filter((p) => groups.has(p))
  const others = [...groups.keys()].filter((p) => !PLATFORM_ORDER.includes(p))
  return [...order, ...others].map((platform) => ({
    platform,
    info: platformInfo(platform),
    // visibleEvents 已是时间正序，数组末尾即最新，对应栏内底部
    events: groups.get(platform).slice()
  }))
})

/** 聚合流的滚动状态（未读条数等）。 */
const feedState = computed(() => scrollStates.feed || { stuck: true, pending: 0 })

/**
 * 新消息到达后：贴着底部就自动跟随，否则累计数量提示用户。
 *
 * 监听事件总数的变化，而不是数组长度——过滤条件变化不应触发滚动。
 */
watch(
  () => visibleEvents.value.length,
  async (len, oldLen) => {
    if (len <= oldLen) return
    await nextTick()
    notify('feed', len - oldLen)
    // 多栏模式：每一栏独立跟随
    for (const col of columns.value) {
      notify(col.platform, 1)
    }
  }
)

/**
 * 首屏（历史到达或第一条实时弹幕）直接定位到底部，
 * 避免一进来看到最旧的历史，新弹幕明明在底部却看不见。
 */
let initialScrolled = false
watch(events, async (list) => {
  if (initialScrolled || !list.length) return
  initialScrolled = true
  await nextTick()
  scrollToBottom('feed', false)
  for (const col of columns.value) scrollToBottom(col.platform, false)
})

/** 切回聚合流时同步贴底状态。 */
watch(viewMode, async () => {
  await nextTick()
  if (viewMode.value === 'aggregate') scrollToBottom('feed', false)
})

/**
 * 平台标签上显示的数字：该直播间的实时在线人数。
 *
 * 没有收到统计消息时（还没上报在线人数）显示 0，
 * 悬停提示里会列出各直播间的明细。
 */
function onlineOf (platform) {
  const info = activePlatforms.value.find((p) => p.platform === platform)
  return info ? info.online : 0
}

/** 某栏的未读条数，用于该栏内的「回到底部」按钮。 */
function columnPending (platform) {
  return (scrollStates[platform] || {}).pending || 0
}

/** 悬停提示：列出该平台各直播间的在线人数。 */
function onlineTitle (platform) {
  const info = activePlatforms.value.find((p) => p.platform === platform)
  if (!info || !info.onlineRooms.length) return '实时在线人数'
  const lines = info.onlineRooms.map(
    (r) => `${r.room || '当前直播'}：${r.online} 人在线`
  )
  return `实时在线人数（合计 ${info.online}）\n${lines.join('\n')}`
}

function toggleFocus (platform) {
  focusPlatform.value = focusPlatform.value === platform ? null : platform
}

function togglePlatform (platform) {
  const map = settings.value.platforms || {}
  // 三态：未设置=显示，false=隐藏。再次点击恢复显示。
  map[platform] = map[platform] === false ? true : false
  settings.value.platforms = { ...map }
}

const statusText = computed(() => {
  if (!connected.value) return '连接中…'
  const totalOnline = activePlatforms.value.reduce((sum, p) => sum + (p.online || 0), 0)
  return `已连接 · 真实数据　${totalOnline} 人在线　${visibleEvents.value.length} 条弹幕`
})
</script>

<template>
  <div class="app" :class="{ dense: settings.dense }" :style="{ '--font-scale': settings.fontScale }">
    <!-- 顶部：标题栏 -->
    <header class="topbar">
      <div class="brand">
        <div class="logo">✦</div>
        <div class="brand-text">
          <h1>弹幕聚合</h1>
          <p>蜀杨兰园直播间</p>
        </div>
      </div>
      <button class="icon-btn" title="设置" @click="showSettings = true">
        <span class="gear">⚙</span>
        <span v-if="activeFilterCount > 0" class="badge-dot">{{ activeFilterCount }}</span>
      </button>
    </header>

    <!-- 平台标签：只列出监听到的平台 -->
    <nav class="platform-tabs">
      <button
        v-for="p in activePlatforms"
        :key="p.platform"
        class="tab"
        :class="{ active: focusPlatform === p.platform, muted: !platformAllowed(p.platform) }"
        :style="{ '--pc': p.color || platformInfo(p.platform).color }"
        @click="toggleFocus(p.platform)"
      >
        <span class="dot"></span>
        <span class="tab-name">{{ p.label || platformInfo(p.platform).label }}</span>
        <span class="tab-count" :title="onlineTitle(p.platform)">👤 {{ onlineOf(p.platform) }}</span>
      </button>
      <span v-if="!activePlatforms.length" class="no-platform">等待平台接入…</span>
    </nav>

    <!-- 状态栏 + 视图切换 -->
    <div class="statusbar">
      <div class="status-left">
        <span class="live-dot" :class="{ on: connected }"></span>
        <span class="status-text">{{ statusText }}</span>
      </div>
      <div class="mode-switch">
        <button :class="{ on: viewMode === 'aggregate' }" @click="viewMode = 'aggregate'">聚合流</button>
        <button :class="{ on: viewMode === 'columns' }" @click="viewMode = 'columns'">多栏同看</button>
      </div>
    </div>

    <!-- 主体 -->
    <main class="content">
      <!-- 聚合流 -->
      <section v-if="viewMode === 'aggregate'" class="feed-wrap">
        <div class="feed" :ref="(el) => register('feed', el)" @scroll="onScroll('feed')">
          <article
            v-for="event in aggregateEvents"
            :key="event.id"
            class="card"
            :style="{ '--pc': platformInfo(event.platform).color }"
          >
            <div class="card-icon">{{ kindIcon(event.kind) }}</div>
            <div class="card-body">
              <div class="card-head">
                <span v-if="settings.showPlatformTag" class="plat-tag">{{ platformInfo(event.platform).label }}</span>
                <span v-if="settings.showTimestamp" class="time">{{ formatTime(event.timestamp) }}</span>
              </div>
              <div class="text">
                <span v-if="event.nickname" class="nick" :style="{ color: nickColor(event.nickname) }">{{ event.nickname }}</span>
                <span class="body">{{ formatBody(event) }}</span>
              </div>
            </div>
          </article>
          <p v-if="!aggregateEvents.length" class="empty">暂无弹幕</p>
        </div>

        <!-- 向上翻阅时提示还有新消息 -->
        <button
          v-if="feedState.pending > 0"
          class="jump-btn"
          @click="scrollToBottom('feed', true)"
        >
          ↓ {{ feedState.pending }} 条新消息
        </button>
      </section>

      <!-- 多栏同看：桌面并列，移动端上下分区，所有平台同时可见 -->
      <div v-else class="columns-wrap">
        <section class="columns">
          <div
            v-for="col in columns"
            :key="col.platform"
            class="column"
            :style="{ '--pc': col.info.color }"
          >
            <div class="col-head">
              <span class="col-name">{{ col.info.label }}</span>
              <span class="col-count">{{ onlineOf(col.platform) }} 人在线</span>
            </div>
            <div
              class="col-body"
              :ref="(el) => register(col.platform, el)"
              @scroll="onScroll(col.platform)"
            >
              <article v-for="event in col.events" :key="event.id" class="mini-card">
                <div class="text">
                  <span v-if="event.nickname" class="nick" :style="{ color: nickColor(event.nickname) }">{{ event.nickname }}</span>
                  <span class="body">{{ formatBody(event) }}</span>
                </div>
                <span v-if="settings.showTimestamp" class="mini-time">{{ formatTime(event.timestamp) }}</span>
              </article>
              <p v-if="!col.events.length" class="empty">暂无</p>
            </div>
            <button
              v-if="columnPending(col.platform) > 0"
              class="jump-btn col-jump"
              @click="scrollToBottom(col.platform, true)"
            >
              ↓ {{ columnPending(col.platform) }}
            </button>
          </div>
          <p v-if="!columns.length" class="empty">暂无平台接入</p>
        </section>
      </div>
    </main>

    <!-- 底部导航 -->
    <nav class="tabbar">
      <button class="tabbar-item" :class="{ on: viewMode === 'aggregate' }" @click="viewMode = 'aggregate'">
        <span class="tb-icon">☰</span><span>弹幕流</span>
      </button>
      <button class="tabbar-item" :class="{ on: showSettings }" @click="showSettings = true">
        <span class="tb-icon">⛶</span><span>设置</span>
      </button>
      <button class="tabbar-item" @click="clearAll">
        <span class="tb-icon">🗑</span><span>清空</span>
      </button>
    </nav>

    <!-- 设置抽屉 -->
    <div v-if="showSettings" class="drawer-mask" @click.self="showSettings = false">
      <aside class="drawer">
        <div class="drawer-head">
          <h2>设置</h2>
          <button class="icon-btn" @click="showSettings = false">✕</button>
        </div>

        <div class="drawer-body">
          <section class="group">
            <h3>弹幕过滤</h3>
            <div class="kind-grid">
              <label v-for="(label, kind) in KIND_LABELS" :key="kind" class="kind-chip">
                <input type="checkbox" v-model="settings.kinds[kind]" />
                <span>{{ label }}</span>
              </label>
            </div>
          </section>

          <section class="group">
            <h3>平台过滤</h3>
            <label v-for="p in activePlatforms" :key="p.platform" class="row">
              <input type="checkbox" :checked="platformAllowed(p.platform)" @change="togglePlatform(p.platform)" />
              <span class="row-name" :style="{ color: p.color }">{{ p.label }}</span>
            </label>
            <p v-if="!activePlatforms.length" class="hint">暂无平台接入</p>
          </section>

          <section class="group">
            <h3>关键词过滤</h3>
            <input class="text-input" v-model="settings.keywords" placeholder="逗号分隔，命中即隐藏" />
            <h3 class="mt">隐藏昵称</h3>
            <input class="text-input" v-model="settings.hideNicknames" placeholder="逗号分隔的昵称" />
            <label class="row mt">
              <input type="checkbox" v-model="settings.onlyEmoji" />
              <span>只看带表情的消息</span>
            </label>
            <label class="row">
              <input type="checkbox" v-model="settings.showViewerCount" />
              <span>显示人数播报（在标签上已显示实时在线人数）</span>
            </label>
          </section>

          <section class="group">
            <h3>字体调整</h3>
            <label class="row slider-row">
              <span>字号</span>
              <input type="range" min="0.8" max="1.6" step="0.05" v-model.number="settings.fontScale" />
              <span class="slider-val">{{ Math.round(settings.fontScale * 100) }}%</span>
            </label>
            <label class="row">
              <input type="checkbox" v-model="settings.showTimestamp" />
              <span>显示时间</span>
            </label>
            <label class="row">
              <input type="checkbox" v-model="settings.showPlatformTag" />
              <span>显示平台标签</span>
            </label>
            <label class="row">
              <input type="checkbox" v-model="settings.dense" />
              <span>紧凑排版</span>
            </label>
          </section>

          <section class="group">
            <h3>滚动跟随</h3>
            <label class="row slider-row">
              <span>自动跟随阈值</span>
              <input type="range" min="0" max="600" step="20" v-model.number="settings.autoScrollThreshold" />
              <span class="slider-val">{{ settings.autoScrollThreshold }}px</span>
            </label>
            <p class="hint">
              最新弹幕距底部不超过该距离时自动滚到底部。调大可减少“新消息”按钮提示；设为 0 则只在完全贴底时跟随。
            </p>
          </section>
        </div>

        <div class="drawer-foot">
          <button class="ghost-btn" @click="reset">恢复默认</button>
          <button class="accent-btn" @click="showSettings = false">完成</button>
        </div>
      </aside>
    </div>
  </div>
</template>

<style src="./styles.css"></style>
