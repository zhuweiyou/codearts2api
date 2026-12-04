/**
 * 渠道管理页账号卡片 Token 用量标注：
 * 在每个账号卡片的账号名后追加「1天 XXM · 7天 XXM · 30天 XXM」，悬停展示精确 token 数。
 */
import { useEffect, useRef } from "react"

import { getProviderOrder, subscribeCreditsStale } from "../../api/credits-stale"
import { fmt, fmtTokensM } from "../overview/format"
import styles from "./AccountTokenUsage.module.less"

interface AccountTokenWindow {
  d1: number
  d7: number
  d30: number
}

const MARKER_ATTR = "data-c2a-account-tokens"
const REFRESH_MS = 30_000

function selectedProviderId(): string {
  const button = document.querySelector<HTMLButtonElement>(
    '.dim-jh-providerRow[data-provider] button.dim-jh-provider[aria-selected="true"]',
  )
  return button?.closest<HTMLElement>(".dim-jh-providerRow[data-provider]")?.getAttribute("data-provider") || ""
}

function buildText(usage: AccountTokenWindow): string {
  return `1天 ${fmtTokensM(usage.d1)} · 7天 ${fmtTokensM(usage.d7)} · 30天 ${fmtTokensM(usage.d30)}`
}

function buildTitle(usage: AccountTokenWindow): string {
  return [
    `近 1 天（今日）：${fmtTokensM(usage.d1)}（${fmt(usage.d1)} tokens）`,
    `近 7 天：${fmtTokensM(usage.d7)}（${fmt(usage.d7)} tokens）`,
    `近 30 天：${fmtTokensM(usage.d30)}（${fmt(usage.d30)} tokens）`,
  ].join("\n")
}

export function AccountTokenUsage() {
  const usageByProviderRef = useRef<Map<string, Record<string, AccountTokenWindow>>>(new Map())
  const activeProviderRef = useRef<string>("")
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const renderBadges = () => {
      const provider = selectedProviderId()
      const cards = Array.from(document.querySelectorAll<HTMLElement>("main.dim-jh-panel .dim-jh-accountCard"))
      if (!provider || cards.length === 0) return

      const usageMap = usageByProviderRef.current.get(provider)
      if (!usageMap) return

      const order = getProviderOrder(provider)
      const idByName = new Map<string, string>()
      for (const item of order) {
        if (item.nickname) idByName.set(item.nickname, item.id)
        idByName.set(item.id, item.id)
      }

      cards.forEach((card, index) => {
        const top = card.querySelector<HTMLElement>(".dim-jh-accountTop")
        const nameEl = top?.querySelector<HTMLElement>(".dim-jh-accountName")
        if (!top || !nameEl) return

        const nameText = nameEl.textContent?.trim() ?? ""
        let accountId = ""
        if (order.length === cards.length) {
          const entry = order[index]
          const expectedName = entry?.nickname || entry?.id || ""
          if (entry && (!nameText || nameText === expectedName)) {
            accountId = entry.id
          }
        }
        if (!accountId && nameText) {
          accountId = idByName.get(nameText) ?? (usageMap[nameText] ? nameText : "")
        }

        const usage: AccountTokenWindow = (accountId && usageMap[accountId]) || { d1: 0, d7: 0, d30: 0 }
        let span = top.querySelector<HTMLSpanElement>(`[${MARKER_ATTR}="1"]`)
        if (!span) {
          span = document.createElement("span")
          span.setAttribute(MARKER_ATTR, "1")
          span.className = styles.usageBadge
          nameEl.insertAdjacentElement("afterend", span)
        }
        const nextText = buildText(usage)
        const nextTitle = buildTitle(usage)
        if (span.textContent !== nextText) span.textContent = nextText
        if (span.title !== nextTitle) span.title = nextTitle
      })
    }

    const fetchProviderUsage = async (provider: string) => {
      if (!provider) return
      controllerRef.current?.abort()
      const controller = new AbortController()
      controllerRef.current = controller
      try {
        const res = await fetch(`/admin/dashboard/api/account-tokens?provider=${encodeURIComponent(provider)}`, {
          credentials: "same-origin",
          headers: { accept: "application/json" },
          signal: controller.signal,
        })
        if (!res.ok) return
        const data: any = await res.json()
        if (controller.signal.aborted) return
        const accounts = data && typeof data.accounts === "object" && data.accounts !== null ? data.accounts : {}
        usageByProviderRef.current.set(provider, accounts)
        renderBadges()
      } catch {
        /* 忽略取消或偶发网络错误 */
      }
    }

    let scheduled = false
    const scheduleSync = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        const provider = selectedProviderId()
        if (provider && provider !== activeProviderRef.current) {
          activeProviderRef.current = provider
          void fetchProviderUsage(provider)
        }
        renderBadges()
      })
    }

    scheduleSync()
    const unsubscribe = subscribeCreditsStale(scheduleSync)
    const observer = new MutationObserver(scheduleSync)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-selected"],
    })
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && activeProviderRef.current) {
        void fetchProviderUsage(activeProviderRef.current)
      }
    }, REFRESH_MS)

    return () => {
      controllerRef.current?.abort()
      window.clearInterval(timer)
      unsubscribe()
      observer.disconnect()
      for (const el of Array.from(document.querySelectorAll(`[${MARKER_ATTR}="1"]`))) {
        el.remove()
      }
    }
  }, [])

  return null
}
