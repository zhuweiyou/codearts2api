import { useEffect, useRef } from "react"

const REF_RE = /^[A-Z0-9_]{3,}_ACCOUNT_[A-Z0-9]{4,}$/

/** 在上游账号卡片（shadow DOM 内）注入「备注」显示与编辑入口。键=凭据 ref。 */
export function AccountNotesPanel() {
  const notesRef = useRef<Record<string, string>>({})

  useEffect(() => {
    let alive = true
    void fetch("/admin/account-notes", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((data) => {
        if (alive && data && typeof data.notes === "object") notesRef.current = data.notes
      })
      .catch(() => {})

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

    const save = async (ref: string, note: string) => {
      const res = await fetch("/admin/account-notes", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ref, note }),
      }).then((r) => r.json())
      if (res && typeof res.notes === "object") notesRef.current = res.notes
      return (res?.notes ?? {})[ref] ?? ""
    }

    const decorate = () => {
      for (const node of deepAll("span,div,code,td,p,strong")) {
        const text = (node.textContent || "").trim()
        if (!REF_RE.test(text)) continue
        // 向上找到账号卡片容器（含「凭据」文案且含按钮）
        let card: HTMLElement | null = node as HTMLElement
        for (let i = 0; i < 8 && card?.parentElement; i += 1) {
          card = card.parentElement
          const t = card.textContent || ""
          if (t.includes("凭据") && card.querySelectorAll("button").length >= 2) break
        }
        const host = (card ?? (node as HTMLElement)) as HTMLElement
        if (host.dataset.c2aNoteRef === text) continue
        host.dataset.c2aNoteRef = text

        const wrap = document.createElement("span")
        wrap.setAttribute("data-c2a-note", "1")
        wrap.style.cssText = "display:inline-flex;align-items:center;gap:6px;margin-left:8px;flex-wrap:wrap"
        const chip = document.createElement("span")
        chip.style.cssText =
          "font-size:12px;padding:2px 8px;border-radius:999px;background:rgba(127,127,127,.18);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = "c2a-btn"
        btn.style.cssText = "padding:2px 8px;font-size:12px;height:auto"
        const refresh = () => {
          const note = notesRef.current[text]
          chip.textContent = note ? `备注：${note}` : ""
          chip.style.display = note ? "inline-block" : "none"
          btn.textContent = note ? "改备注" : "备注"
        }
        refresh()
        btn.addEventListener("click", (event) => {
          event.stopPropagation()
          const input = window.prompt(`设置账号 ${text} 的备注（留空清除）`, notesRef.current[text] ?? "")
          if (input === null) return
          void save(text, input).then(refresh)
        })
        wrap.appendChild(chip)
        wrap.appendChild(btn)
        // 插到凭据 ref 之后
        const anchor = node as HTMLElement
        anchor.insertAdjacentElement("afterend", wrap)
      }
    }

    const timer = window.setInterval(decorate, 1200)
    decorate()
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  return null
}
