import { useEffect, useRef } from "react"

/**
 * 渠道页账号卡片「备注」：与凭据同一行内联展示，就地编辑（无弹窗）。
 *
 * - 存储：<home>/account-notes.json（键 = 卡片上的凭据 ref，形如 RACCOON_ACCOUNT_XXXXXXXX）。
 * - 长度 ≤10 字（任意字符，按码点截断）。
 * - 无备注 → 虚线「+ 备注」；有备注 → 完整文字 + ✎；点击才变输入框。
 * - 备注容器禁拖拽（上游卡片可拖拽排序），chip 文字可选中复制。
 * - 加载完成后主动 decorate()，已注入节点会被**更新**而非跳过（修复回填竞态）。
 */
const REF_RE = /^[A-Z0-9_]{3,}_(ACCOUNT|ANON)_[A-Z0-9]{4,}$/
const MAX_LEN = 10

export function AccountNotesPanel() {
  const notesRef = useRef<Record<string, string>>({})

  useEffect(() => {
    let alive = true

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
      for (const card of deepAll("div")) {
        const cls = (card.className || "").toString()
        if (!cls.includes("dim-jh-accountCard")) continue
        let code: Element | undefined
        let ref = ""
        for (const c of Array.from(card.querySelectorAll("code"))) {
          const txt = (c.textContent || "").trim()
          if (REF_RE.test(txt)) {
            code = c
            ref = txt
            break
          }
        }
        if (!code || !ref) continue
        const note = notesRef.current[ref] ?? ""
        const wrap = card.querySelector('[data-c2a-note="1"]') as HTMLElement | null
        if (!wrap) {
          const created = document.createElement("span")
          created.setAttribute("data-c2a-note", "1")
          created.setAttribute("draggable", "false")
          created.style.cssText =
            "display:inline-flex;align-items:center;gap:6px;margin-left:10px;vertical-align:middle;font-size:12px;line-height:18px;white-space:nowrap;user-select:text;-webkit-user-select:text"
          created.addEventListener("mousedown", (e) => e.stopPropagation())
          created.addEventListener("dragstart", (e) => {
            e.preventDefault()
            e.stopPropagation()
          })
          const chip = document.createElement("span")
          chip.setAttribute("data-c2a-chip", "1")
          chip.style.cssText =
            "max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 9px;border-radius:999px;background:rgba(127,127,127,.18)"
          chip.addEventListener("click", (e) => e.stopPropagation())
          const edit = document.createElement("button")
          edit.type = "button"
          edit.className = "c2a-btn"
          edit.setAttribute("data-c2a-edit", "1")
          edit.textContent = "✎"
          edit.title = "编辑备注"
          edit.style.cssText = "padding:0 6px;height:20px;font-size:12px;line-height:18px;opacity:.65;border-radius:6px"
          const input = document.createElement("input")
          input.type = "text"
          input.maxLength = MAX_LEN
          input.placeholder = "备注"
          input.style.cssText =
            "width:96px;padding:1px 8px;font-size:12px;line-height:18px;border-radius:6px;border:1px solid rgba(127,127,127,.45);background:transparent;color:inherit;outline:none;display:none"
          const addBtn = document.createElement("button")
          addBtn.type = "button"
          addBtn.className = "c2a-btn"
          addBtn.setAttribute("data-c2a-add", "1")
          addBtn.textContent = "+ 备注"
          addBtn.title = "添加备注（最多 10 字）"
          addBtn.style.cssText =
            "padding:0 8px;height:20px;font-size:12px;line-height:18px;opacity:.6;border-radius:999px;border:1px dashed rgba(127,127,127,.5)"
          const paint = () => {
            const v = notesRef.current[ref] ?? ""
            chip.textContent = v
            chip.style.display = v ? "inline-block" : "none"
            edit.style.display = v ? "inline-flex" : "none"
            addBtn.style.display = v ? "none" : "inline-flex"
          }
          const startEdit = () => {
            chip.style.display = "none"
            edit.style.display = "none"
            addBtn.style.display = "none"
            input.style.display = "inline-block"
            input.value = notesRef.current[ref] ?? ""
            input.focus()
            input.select()
          }
          const stopEdit = (saveIt: boolean) => {
            input.style.display = "none"
            if (saveIt) void save(ref, input.value.trim()).then(() => paint())
            else paint()
          }
          edit.addEventListener("click", (e) => {
            e.stopPropagation()
            startEdit()
          })
          addBtn.addEventListener("click", (e) => {
            e.stopPropagation()
            startEdit()
          })
          input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              stopEdit(true)
            } else if (e.key === "Escape") {
              e.preventDefault()
              stopEdit(false)
            }
          })
          input.addEventListener("blur", () => stopEdit(true))
          created.appendChild(chip)
          created.appendChild(edit)
          created.appendChild(input)
          created.appendChild(addBtn)
          code.insertAdjacentElement("afterend", created)
          paint()
        } else {
          // 已注入：仅更新显示（修复「备注请求后返回不回填」竞态）
          const chip = wrap.querySelector('[data-c2a-chip="1"]') as HTMLElement | null
          const edit = wrap.querySelector('[data-c2a-edit="1"]') as HTMLElement | null
          const addBtn = wrap.querySelector('[data-c2a-add="1"]') as HTMLElement | null
          const input = wrap.querySelector("input") as HTMLInputElement | null
          if (chip) {
            chip.textContent = note
            chip.style.display = note ? "inline-block" : "none"
          }
          if (edit) edit.style.display = note ? "inline-flex" : "none"
          if (addBtn) addBtn.style.display = note ? "none" : "inline-flex"
          if (input && document.activeElement !== input && input.style.display === "none") input.value = note
        }
      }
    }

    const load = async () => {
      try {
        const data = await fetch("/admin/account-notes", { credentials: "same-origin" }).then((r) => r.json())
        if (alive && data && typeof data.notes === "object") {
          notesRef.current = data.notes
          decorate()
        }
      } catch {
        // 忽略单次失败
      }
    }
    void load()
    const loader = window.setInterval(load, 30_000)
    const timer = window.setInterval(decorate, 1500)
    decorate()
    return () => {
      alive = false
      window.clearInterval(loader)
      window.clearInterval(timer)
    }
  }, [])

  return null
}
