import { useEffect, useRef } from "react"

/**
 * 渠道页账号卡片「备注」：与凭据同一行内联展示，就地编辑（无弹窗）。
 *
 * - 存储：<home>/account-notes.json（键 = 卡片上的凭据 ref，形如 RACCOON_ACCOUNT_XXXXXXXX）。
 * - 长度：最多 10 个字符（任意字符，按码点截断，emoji 不会被切半）。
 * - 形态：无备注 → 一个低调的「+ 备注」；有备注 → 完整文字 + 小铅笔；点击才变输入框。
 */
const REF_RE = /^[A-Z0-9_]{3,}_ACCOUNT_[A-Z0-9]{4,}$/
const MAX_LEN = 10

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
        if (card.querySelector('[data-c2a-note="1"]')) continue

        const note = notesRef.current[ref] ?? ""
        const wrap = document.createElement("span")
        wrap.setAttribute("data-c2a-note", "1")
        wrap.setAttribute("draggable", "false")
        wrap.style.cssText =
          "display:inline-flex;align-items:center;gap:6px;margin-left:10px;vertical-align:middle;font-size:12px;line-height:18px;white-space:nowrap;user-select:text;-webkit-user-select:text"
        // ⚠️ 上游账号卡片是**可拖拽排序**的：在备注里选文字会触发 dragstart，把卡片拖走。
        //    这里拦掉来自备注区域的拖拽与鼠标按下冒泡，文字选择仍可用。
        wrap.addEventListener("mousedown", (event) => {
          event.stopPropagation()
        })
        wrap.addEventListener("dragstart", (event) => {
          event.preventDefault()
          event.stopPropagation()
        })

        const chip = document.createElement("span")
        chip.style.cssText =
          "max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 9px;border-radius:999px;background:rgba(127,127,127,.18)"

        const edit = document.createElement("button")
        edit.type = "button"
        edit.className = "c2a-btn"
        edit.textContent = "✎"
        edit.title = "编辑备注"
        edit.style.cssText =
          "padding:0 6px;height:20px;font-size:12px;line-height:18px;opacity:.65;border-radius:6px"

        const input = document.createElement("input")
        input.type = "text"
        input.maxLength = MAX_LEN
        input.placeholder = "备注"
        input.style.cssText =
          "width:96px;padding:1px 8px;font-size:12px;line-height:18px;border-radius:6px;border:1px solid rgba(127,127,127,.45);background:transparent;color:inherit;outline:none"

        const paint = () => {
          const value = notesRef.current[ref] ?? ""
          chip.textContent = value
          chip.style.display = value ? "inline-block" : "none"
          edit.style.display = value ? "inline-flex" : "none"
          edit.style.alignItems = "center"
        }

        const startEdit = () => {
          chip.style.display = "none"
          edit.style.display = "none"
          input.style.display = "inline-block"
          input.value = notesRef.current[ref] ?? ""
          input.focus()
          input.select()
        }
        const stopEdit = (saveIt: boolean) => {
          input.style.display = "none"
          if (saveIt) {
            const value = input.value.trim()
            void save(ref, value).then(() => {
              paint()
              chip.style.display = notesRef.current[ref] ? "inline-block" : "none"
              edit.style.display = notesRef.current[ref] ? "inline-flex" : "none"
            })
          } else {
            paint()
          }
        }

        edit.addEventListener("click", (event) => {
          event.stopPropagation()
          startEdit()
        })
        chip.addEventListener("click", (event) => {
          // chip 文字只用于**选中/复制**，不进编辑（编辑走 ✎ 按钮）。
          event.stopPropagation()
        })
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            stopEdit(true)
          } else if (event.key === "Escape") {
            event.preventDefault()
            stopEdit(false)
          }
        })
        input.addEventListener("blur", () => stopEdit(true))
        input.style.display = "none"

        // 无备注时给一个低调的「+ 备注」入口
        const addBtn = document.createElement("button")
        addBtn.type = "button"
        addBtn.className = "c2a-btn"
        addBtn.textContent = "+ 备注"
        addBtn.title = "添加备注（最多 10 字）"
        addBtn.style.cssText =
          "padding:0 8px;height:20px;font-size:12px;line-height:18px;opacity:.6;border-radius:999px;border:1px dashed rgba(127,127,127,.5)"

        paint()
        addBtn.style.display = note ? "none" : "inline-flex"
        addBtn.addEventListener("click", (event) => {
          event.stopPropagation()
          startEdit()
        })

        wrap.appendChild(chip)
        wrap.appendChild(edit)
        wrap.appendChild(input)
        wrap.appendChild(addBtn)
        code.insertAdjacentElement("afterend", wrap)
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
