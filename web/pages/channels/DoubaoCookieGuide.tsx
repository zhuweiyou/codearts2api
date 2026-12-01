import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import styles from "./DoubaoCookieGuide.module.less"

const MODAL_SELECTOR = '.dim-jh-modal[aria-label="粘贴 Cookie 登录豆包"]'
const GUIDE_PLACEHOLDER = "把刚刚复制的内容粘贴到这里"
const MANUAL_PASTE_HINT = "请点击下方输入框，按 Ctrl+V（macOS ⌘V）手动粘贴。"

type GuideStatus = { tone: "ok" | "error"; text: string }

export function DoubaoCookieGuide() {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const [status, setStatus] = useState<GuideStatus | null>(null)
  const [pasting, setPasting] = useState(false)
  const pastingRef = useRef(false)

  useEffect(() => {
    let host: HTMLDivElement | null = null
    let activeModal: HTMLElement | null = null
    let placeholderTarget: HTMLTextAreaElement | null = null
    let placeholderOriginal = ""
    const hiddenHints: HTMLElement[] = []

    const restoreHints = () => {
      for (const hint of hiddenHints) hint.style.display = ""
      hiddenHints.length = 0
    }

    const restorePlaceholder = () => {
      if (placeholderTarget) placeholderTarget.placeholder = placeholderOriginal
      placeholderTarget = null
      placeholderOriginal = ""
    }

    const enhance = () => {
      const modal = document.querySelector<HTMLElement>(MODAL_SELECTOR)
      const body = modal?.querySelector<HTMLElement>(".dim-jh-modalBody")
      if (!modal || !body) {
        restoreHints()
        restorePlaceholder()
        host?.remove()
        host = null
        activeModal = null
        setHost(null)
        setStatus(null)
        return
      }
      if (activeModal !== modal) {
        restoreHints()
        restorePlaceholder()
        activeModal = modal
        setStatus(null)
      }
      if (!host || !body.contains(host)) {
        host = document.createElement("div")
        body.insertBefore(host, body.firstChild)
        setHost(host)
      }
      for (const child of Array.from(body.children)) {
        if (child === host || !child.matches("p.dim-jh-modalHint, ol.dim-jh-modalHint")) continue
        const hint = child as HTMLElement
        if (hint.style.display !== "none") {
          hiddenHints.push(hint)
          hint.style.display = "none"
        }
      }
      const textarea = body.querySelector<HTMLTextAreaElement>("textarea")
      if (!textarea) {
        restorePlaceholder()
      } else if (placeholderTarget !== textarea) {
        restorePlaceholder()
        placeholderTarget = textarea
        placeholderOriginal = textarea.placeholder
      }
      if (textarea && textarea.placeholder !== GUIDE_PLACEHOLDER) {
        textarea.placeholder = GUIDE_PLACEHOLDER
      }
    }

    let scheduled = false
    const scheduleEnhance = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        enhance()
      })
    }

    enhance()
    const observer = new MutationObserver(scheduleEnhance)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label", "placeholder"],
    })
    return () => {
      observer.disconnect()
      restoreHints()
      restorePlaceholder()
      host?.remove()
    }
  }, [])

  const pasteFromClipboard = async () => {
    if (pastingRef.current) return
    const textarea = document.querySelector<HTMLTextAreaElement>(`${MODAL_SELECTOR} textarea`)
    if (!textarea) return
    const isCurrentTextarea = () =>
      textarea.isConnected && document.querySelector(MODAL_SELECTOR)?.querySelector("textarea") === textarea
    pastingRef.current = true
    setPasting(true)
    try {
      if (typeof navigator.clipboard?.readText !== "function") {
        setStatus({ tone: "error", text: "当前环境不支持自动读取剪贴板（需 HTTPS）。" + MANUAL_PASTE_HINT })
        textarea.focus()
        return
      }
      const text = await navigator.clipboard.readText()
      if (!isCurrentTextarea()) return
      if (!text.trim()) {
        setStatus({ tone: "error", text: "剪贴板里没有内容。请回到豆包页面，重新按第 3 步复制，再点这里。" })
        textarea.focus()
        return
      }
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      if (typeof setter !== "function") {
        setStatus({ tone: "error", text: "当前浏览器无法自动填入内容。" + MANUAL_PASTE_HINT })
        textarea.focus()
        return
      }
      setter.call(textarea, text)
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      if (textarea.value !== text) {
        setStatus({ tone: "error", text: "自动填入失败。" + MANUAL_PASTE_HINT })
        textarea.focus()
        return
      }
      textarea.focus()
      setStatus({ tone: "ok", text: "内容已就绪，点击下方「导入账号」。" })
    } catch (error) {
      if (!isCurrentTextarea()) return
      const denied =
        error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")
      setStatus({
        tone: "error",
        text: (denied ? "浏览器未授予剪贴板读取权限。" : "无法读取剪贴板。") + MANUAL_PASTE_HINT,
      })
      textarea.focus()
    } finally {
      pastingRef.current = false
      setPasting(false)
    }
  }

  if (!host) return null

  return createPortal(
    <section className={styles.guide} aria-label="豆包 Cookie 导入引导">
      <div className={styles.intro}>不用懂 Cookie，照着下面 3 步做。</div>
      <ol className={styles.steps} aria-label="豆包 Cookie 导入步骤">
        <li className={styles.step}>
          <span className={styles.number} aria-hidden="true">
            1
          </span>
          <div>
            <strong>打开豆包并登录</strong>
            <p>使用电脑浏览器打开豆包官网，先完成登录。</p>
          </div>
        </li>
        <li className={styles.step}>
          <span className={styles.number} aria-hidden="true">
            2
          </span>
          <div>
            <strong>打开开发者工具</strong>
            <p>在当前页面按 F12，点击「网络 / Network」，然后刷新页面。</p>
          </div>
        </li>
        <li className={styles.step}>
          <span className={styles.number} aria-hidden="true">
            3
          </span>
          <div>
            <strong>复制请求</strong>
            <p>右键点击任意一条 doubao.com 请求，选择「Copy as cURL / 复制为 cURL」，再回来点下方粘贴。</p>
          </div>
        </li>
      </ol>
      <div className={styles.actions}>
        <a className={styles.open} href="https://www.doubao.com/" target="_blank" rel="noreferrer">
          打开豆包官网
        </a>
        <button type="button" className={styles.paste} onClick={pasteFromClipboard} disabled={pasting}>
          {pasting ? "正在读取…" : "从剪贴板粘贴"}
        </button>
      </div>
      {status ? (
        <div
          className={status.tone === "ok" ? styles.ready : styles.error}
          role={status.tone === "ok" ? "status" : "alert"}
        >
          {status.text}
        </div>
      ) : null}
      <div className={styles.tip}>如果导入失败，请回到豆包页面，重新复制一次。</div>
    </section>,
    host,
  )
}
