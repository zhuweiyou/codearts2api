import { useEffect, useRef } from "react"

/**
 * 在渠道页账号卡片的「积分」行旁注入「今日已用 N 次 · X.XM」（本地 ledger，实时）。
 * 上游个别渠道余额接口滞后时，该指标随消耗实时变化，避免误以为余额卡死。
 * 以**昵称**匹配卡片（卡片标题即昵称）。
 */
export function AccountUsageToday() {
  const usageRef = useRef<Record<string, { requests: number; tokens: number }>>({})

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const data = await fetch("/admin/account-usage-today", { credentials: "same-origin" }).then((r) => r.json())
        if (alive && data && typeof data.usage === "object") usageRef.current = data.usage
      } catch {
        // 忽略单次失败
      }
    }
    void load()
    const loader = window.setInterval(load, 20_000)

    const deepAll = (selector: string): Element[] => {
      const out: Element[] = []
      const walk = (root: Document | ShadowRoot) => {
        out.push(...Array.from(root.querySelectorAll(selector)))
        for (const el of Array.from(root.querySelectorAll("*"))) {
          const sr = (el as HTMLElement).shadowRoot
          if (sr) walk(sr)
        }
      }
      walk(document)
      return out
    }

    const fmt = (n: number) =>
      n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n)

    const decorate = () => {
      const cards = deepAll("div").filter((d) => (d.className || "").toString().includes("dim-jh-accountCard"))
      for (const [name, u] of Object.entries(usageRef.current)) {
        const card = cards.find((c) => (c.textContent || "").includes(name))
        if (!card) continue
        const row = Array.from(card.querySelectorAll("div")).find((d) => {
          const c = (d.className || "").toString()
          return c.includes("dim-jh-metaRow") && (d.textContent || "").includes("积分")
        })
        if (!row) continue
        let chip = row.querySelector('[data-c2a-usage="1"]') as HTMLElement | null
        if (!chip) {
          chip = document.createElement("span")
          chip.setAttribute("data-c2a-usage", "1")
          chip.style.cssText =
            "margin-left:10px;font-size:12px;opacity:.75;white-space:nowrap;display:inline-block;vertical-align:middle"
          row.appendChild(chip)
        }
        chip.textContent = `今日已用 ${u.requests} 次 · ${fmt(u.tokens)}`
      }
    }
    const timer = window.setInterval(decorate, 2000)
    decorate()
    return () => {
      alive = false
      window.clearInterval(loader)
      window.clearInterval(timer)
    }
  }, [])

  return null
}
