/**
 * 渠道管理页积分失败回退标注：
 * 当积分查询失败并回退显示上一次缓存的积分数量时，
 * 在对应账号卡片的积分数值后追加「（积分查询失败）」括号说明，并在悬停提示中展示具体原因与缓存时间。
 */
import { useEffect } from "react"

import {
  getProviderOrder,
  getProviderStaleCredits,
  subscribeCreditsStale,
  type StaleCreditInfo,
} from "../../api/credits-stale"
import { ago } from "../../utils/time"
import styles from "./CreditsStaleBadge.module.less"

const MARKER_ATTR = "data-c2a-credit-stale"
const ORIG_TITLE_ATTR = "data-c2a-credit-orig-title"

function selectedProviderId(): string {
  const button = document.querySelector<HTMLButtonElement>(
    '.dim-jh-providerRow[data-provider] button.dim-jh-provider[aria-selected="true"]',
  )
  return button?.closest<HTMLElement>(".dim-jh-providerRow[data-provider]")?.getAttribute("data-provider") || ""
}

function buildStaleDetail(info: StaleCreditInfo): string {
  const whenText =
    typeof info.cachedAt === "number" && info.cachedAt > 0
      ? `（当前显示上次缓存 · ${ago(new Date(info.cachedAt).toISOString())}）`
      : "（当前显示上次缓存）"
  return `积分查询失败：${info.staleError}${whenText}`
}

function clearBadge(dd: HTMLElement) {
  dd.querySelector(`[${MARKER_ATTR}="1"]`)?.remove()
  if (dd.hasAttribute(ORIG_TITLE_ATTR)) {
    const orig = dd.getAttribute(ORIG_TITLE_ATTR) ?? ""
    if (orig) dd.title = orig
    else dd.removeAttribute("title")
    dd.removeAttribute(ORIG_TITLE_ATTR)
  }
}

function applyBadge(dd: HTMLElement, info: StaleCreditInfo) {
  const detail = buildStaleDetail(info)
  let span = dd.querySelector<HTMLSpanElement>(`[${MARKER_ATTR}="1"]`)
  if (!span) {
    span = document.createElement("span")
    span.setAttribute(MARKER_ATTR, "1")
    span.className = styles.staleHint
    span.textContent = "（积分查询失败）"
    dd.appendChild(span)
  }
  if (!dd.hasAttribute(ORIG_TITLE_ATTR)) {
    dd.setAttribute(ORIG_TITLE_ATTR, dd.title || "")
  }
  const orig = dd.getAttribute(ORIG_TITLE_ATTR) || ""
  const nextTitle = orig ? `${orig}\n\n${detail}` : detail
  if (dd.title !== nextTitle) dd.title = nextTitle
}

export function CreditsStaleBadge() {
  useEffect(() => {
    const sync = () => {
      const provider = selectedProviderId()
      const cards = Array.from(document.querySelectorAll<HTMLElement>("main.dim-jh-panel .dim-jh-accountCard"))
      if (!provider || cards.length === 0) return

      const staleMap = getProviderStaleCredits(provider)
      const order = getProviderOrder(provider)
      const byName = new Map<string, StaleCreditInfo>()
      for (const info of staleMap.values()) {
        if (info.nickname) byName.set(info.nickname, info)
        byName.set(info.accountId, info)
      }

      cards.forEach((card, index) => {
        const dd = card.querySelector<HTMLElement>("dd.dim-jh-creditValue")
        if (!dd) return
        if (staleMap.size === 0) {
          clearBadge(dd)
          return
        }
        const nameText = card.querySelector<HTMLElement>(".dim-jh-accountName")?.textContent?.trim() ?? ""
        let matched: StaleCreditInfo | undefined
        if (order.length === cards.length) {
          const entry = order[index]
          const expectedName = entry?.nickname || entry?.id || ""
          if (entry && (!nameText || nameText === expectedName)) {
            matched = staleMap.get(entry.id)
          }
        }
        if (!matched && nameText) {
          matched = byName.get(nameText)
        }

        if (matched) applyBadge(dd, matched)
        else clearBadge(dd)
      })
    }

    let scheduled = false
    const scheduleSync = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        sync()
      })
    }

    sync()
    const unsubscribe = subscribeCreditsStale(scheduleSync)
    const observer = new MutationObserver(scheduleSync)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-selected"],
    })
    return () => {
      unsubscribe()
      observer.disconnect()
      for (const dd of Array.from(document.querySelectorAll<HTMLElement>("dd.dim-jh-creditValue"))) {
        clearBadge(dd)
      }
    }
  }, [])

  return null
}
