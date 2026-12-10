/**
 * 滚动跟随：模拟真实直播间的弹幕流。
 *
 * 行为：
 * - 最新弹幕距容器底部不超过阈值时，新消息到达自动滚到底部；
 * - 用户向上翻阅超过阈值后停止跟随，并累计「未读」条数；
 * - 点击「回到底部」按钮恢复跟随。
 *
 * 阈值可传数字、ref 或返回数字的函数，便于设置页实时调整。
 * 每个滚动容器用独立的 key 管理状态（聚合流用 ``feed``，
 * 多栏模式用平台名），互不干扰。
 */

import { nextTick, reactive, watch } from 'vue'

export function useAutoScroll (threshold = 60) {
  /** key -> { stuck: 是否贴底, pending: 未读条数 } */
  const states = reactive({})
  /** key -> 滚动容器 DOM */
  const containers = {}

  /** 兼容数字 / ref / getter 三种传参形式。 */
  function resolveThreshold () {
    const raw = typeof threshold === 'function'
      ? threshold()
      : threshold && typeof threshold === 'object' && 'value' in threshold
        ? threshold.value
        : threshold
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? value : 0
  }

  /** 取（并按需初始化）某个容器的状态。 */
  function stateOf (key) {
    if (!states[key]) states[key] = { stuck: true, pending: 0 }
    return states[key]
  }

  /** 注册 / 注销滚动容器（配合模板里的函数式 ref）。 */
  function register (key, el) {
    if (el) {
      containers[key] = el
    } else {
      delete containers[key]
    }
  }

  /** 最新弹幕距底部是否在阈值内。 */
  function isAtBottom (el) {
    if (!el) return true
    return el.scrollHeight - el.scrollTop - el.clientHeight <= resolveThreshold()
  }

  /** 阈值变化时立即重算各容器的跟随状态，不必等用户再滚一次。 */
  watch(resolveThreshold, () => {
    for (const key of Object.keys(states)) {
      const state = stateOf(key)
      state.stuck = isAtBottom(containers[key])
      if (state.stuck) state.pending = 0
    }
  })

  /** 用户手动滚动时更新状态。 */
  function onScroll (key) {
    const state = stateOf(key)
    const atBottom = isAtBottom(containers[key])
    state.stuck = atBottom
    if (atBottom) state.pending = 0
  }

  /** 滚到底部并恢复跟随。 */
  function scrollToBottom (key, smooth = true) {
    const el = containers[key]
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    const state = stateOf(key)
    state.stuck = true
    state.pending = 0
  }

  /**
   * 有新内容进来时调用。
   *
   * 距底部在阈值内就自动跟随；否则累计未读条数，等用户点「回到底部」。
   */
  async function notify (key, delta) {
    await nextTick()
    const state = stateOf(key)
    if (state.stuck) {
      scrollToBottom(key, true)
    } else {
      state.pending += Math.max(0, delta)
    }
  }

  return { states, register, onScroll, scrollToBottom, notify }
}
