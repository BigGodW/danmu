import { ref, computed, watch } from 'vue'
import { KIND_ORDER } from './platforms'

const STORAGE_KEY = 'danmaku-settings-v1'

/** 默认设置。 */
function defaults () {
  return {
    // 过滤：事件类型开关
    kinds: Object.fromEntries(KIND_ORDER.map((k) => [k, true])),
    // 过滤：平台开关（null 表示跟随后台，即「有数据就显示」）
    platforms: {},
    // 过滤：关键词（逗号分隔，命中则隐藏）
    keywords: '',
    // 过滤：隐藏昵称为这些值的消息（逗号分隔）
    hideNicknames: '',
    // 过滤：只显示含图片/表情的消息
    onlyEmoji: false,
    // 过滤：人数播报（"当前观看人数: 32" 这类统计消息）默认不显示，
    // 在线人数已经在平台标签上给出了，不必在弹幕流里反复刷屏
    showViewerCount: false,
    // 滚动跟随：最新弹幕距底部不超过该像素值时自动滚到底部
    // 默认放大到 200px，避免轻微上翻就频繁出现「新消息」按钮
    autoScrollThreshold: 200,
    // 字体
    fontScale: 1,
    fontFamily: 'system',
    showTimestamp: true,
    showPlatformTag: true,
    dense: false
  }
}

/**
 * 弹幕显示设置：过滤条件 + 字体调整。
 *
 * 设置保存在 localStorage，刷新页面不丢。
 */
export function useSettings () {
  let saved = {}
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}
  } catch {
    saved = {}
  }

  // 浅合并会让旧存档里缺失的 kind / platform 键变成 undefined，
  // 进而被 passes() 当成「关闭」，导致点赞、等级等新类型莫名消失。
  // 这里把两层映射分别与默认值合并，保证新增类型默认开启。
  const base = defaults()
  const settings = ref({
    ...base,
    ...saved,
    kinds: { ...base.kinds, ...(saved.kinds || {}) },
    platforms: { ...base.platforms, ...(saved.platforms || {}) }
  })

  // 合并时补齐新增字段，避免旧存档缺键
  watch(
    settings,
    (value) => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
      } catch {
        /* 隐私模式下写入会失败，忽略即可 */
      }
    },
    { deep: true }
  )

  const keywordList = computed(() =>
    settings.value.keywords
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
  )

  const nicknameList = computed(() =>
    settings.value.hideNicknames
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
  )

  /** 平台是否放行：未在设置里显式关闭的都放行。 */
  function platformAllowed (platform) {
    const map = settings.value.platforms || {}
    return map[platform] !== false
  }

  /** 判断一条事件是否应该展示。 */
  function passes (event) {
    // 只有显式关掉的类型才隐藏；旧存档缺键（undefined）时默认放行
    if (settings.value.kinds[event.kind] === false) return false
    if (!platformAllowed(event.platform)) return false

    // 人数播报默认隐藏：在线人数改在平台标签上显示
    if (event.viewerNotice && !settings.value.showViewerCount) return false

    const nickname = (event.nickname || '').trim()
    if (nicknameList.value.length && nicknameList.value.includes(nickname)) return false

    const keywords = keywordList.value
    if (keywords.length) {
      const haystack = `${event.content || ''} ${event.gift_name || ''} ${nickname}`
      if (keywords.some((kw) => haystack.includes(kw))) return false
    }

    if (settings.value.onlyEmoji) {
      const text = `${event.content || ''}${event.gift_name || ''}`
      if (!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text)) return false
    }

    return true
  }

  function reset () {
    settings.value = defaults()
  }

  /** 已启用的过滤项数量，用于在设置按钮上显示角标。 */
  const activeFilterCount = computed(() => {
    let n = 0
    for (const k of KIND_ORDER) {
      if (!settings.value.kinds[k]) n += 1
    }
    n += Object.values(settings.value.platforms || {}).filter((v) => v === false).length
    if (keywordList.value.length) n += 1
    if (nicknameList.value.length) n += 1
    if (settings.value.onlyEmoji) n += 1
    return n
  })

  return {
    settings,
    keywordList,
    nicknameList,
    platformAllowed,
    passes,
    reset,
    activeFilterCount
  }
}
