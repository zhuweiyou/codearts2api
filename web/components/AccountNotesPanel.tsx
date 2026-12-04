import { useEffect, useRef } from "react"

/**
 * 渠道页账号卡片「备注」：就地编辑（无弹窗），保存到我们自己的存储
 * （<home>/account-notes.json，键 = 卡片上显示的凭据 ref，如 CODEARTS_ACCOUNT_44C17DA9）。
 *
 * 注入点：上游账号卡片的 `dim-jh-metaRow`（含「凭据 xxx」那一行），
 * 在其后插入备注行；ref 从同一行里的 <code> 元素精确取（避免取到整行文本）。
 */
const REF_RE = /^[A-Z0-9_]{3,}_ACCOUNT_[A-Z0-9]{4,}$/

export function AccountNotesPanel() {
  const notesRef = useRef<Record<string, string>>({})
  const editingRef = useRef<HTMLInputElement | null>(null)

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
      try {
        const res = await fetch("/admin/account-notes", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ref, note }),
        }).then((r) => r.json())
        if (res && typeof res.notes === "object") notesRef.current = res.notes
        return (res?.notes ?? {})[ref] ?? ""
      } catch {
        return notesRef.current[ref] ?? ""
      }
    }

    const decorate = () => {
      // 逐个账号卡片处理（class 含 dim-jh-accountCard）
      for (const card of deepAll("div")) {
        const cls = (card.className || "").toString()
        if (!cls.includes("dim-jh-accountCard")) continue
        // 找凭据 ref：卡片内 <code> 元素文本
        let ref = ""
        for (const code of Array.from(card.querySelectorAll("code"))) {
          const txt = (code.textContent || "").trim()
          if (REF_RE.test(txt)) {
            ref = txt
            break
          }
        }
        if (!ref) continue
        const existing = card.querySelector('[data-c2a-note="1"]')
        const note = notesRef.current[ref] ?? ""
        if (existing) {
          const input = existing.querySelector("input") as HTMLInputElement | null
          const chip = existing.querySelector('[data-c2a-chip="1"]') as HTMLElement | null
          if (chip) chip.textContent = note
          if (input && document.activeElement !== input && input.value !== note) input.value = note
          continue
        }
        // 注入备注行
        const metaRow = Array.from(card.querySelectorAll("div")).find((d) =>
          (d.className || "").toString().includes("dim-jh-metaRow"),
        )
        const host = metaRow ?? card
        const wrap = document.createElement("div")
        wrap.setAttribute("data-c2a-note", "1")
        wrap.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px"
        const label = document.createElement("span")
        label.style.cssText = "opacity:.7;font-size:12px"
        label.textContent = "备注"
        const chip = document.createElement("span")
        chip.setAttribute("data-c2a-chip", "1")
        chip.style.cssText =
          "font-size:12px;padding:2px 8px;border-radius:999px;background:rgba(127,127,127,.18);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
        chip.textContent = note
        chip.style.display = note ? "inline-block" : "none"
        const input = document.createElement("input")
        input.type = "text"
        input.maxLength = 120
        input.placeholder = "写点备注…"
        input.value = note
        input.style.cssText =
          "flex:1;min-width:140px;font-size:12px;padding:3px 8px;border-radius:6px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit"
        const commit = async () => {
          const value = input.value.trim()
          const saved = await save(ref, value)
          chip.textContent = saved
          chip.style.display = saved ? "inline-block" : "none"
          if (input.value !== saved) input.value = saved
        }
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            void commit().then(() => input.blur())
          }
          if (event.key === "Escape") {
            input.value = notesRef.current[ref] ?? ""
            input.blur()
          }
        })
        input.addEventListener("blur", () => void commit())
        wrap.appendChild(label)
        wrap.appendChild(chip)
        wrap.appendChild(input)
        host.appendChild(wrap)
        editingRef.current = input
      }
    }

    const timer = window.setInterval(decorate, 1500)
    decorate()
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  return null
}
