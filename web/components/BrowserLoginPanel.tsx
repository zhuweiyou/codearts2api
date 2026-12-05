import { useCallback, useEffect, useRef, useState } from "react"

type Realm = "today" | "todayintl" | "doubao"

const REALM_LABEL: Record<Realm, string> = {
  today: "Today（国内版）",
  todayintl: "Today（国际版）",
  doubao: "豆包",
}

const VNC_URL = "/admin/login-view/vnc.html?autoconnect=true&path=admin/login-view/"
const PAGE_W = 1024
const PAGE_H = 800

/**
 * 后台内嵌登录画面（扫码免 VNC）：轮询服务器登录浏览器截图并展示，
 * 支持转发点击（用于「同意并继续」等按钮）。完成后自动刷新账号列表。
 */
export function BrowserLoginPanel() {
  const [realm, setRealm] = useState<Realm | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const [status, setStatus] = useState<string>("正在启动服务器浏览器…")
  const [busy, setBusy] = useState(false)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const timerRef = useRef<number | null>(null)

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const close = useCallback(() => {
    stop()
    setRealm(null)
    setImage(null)
    setStatus("")
    setBusy(false)
  }, [stop])

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ realm: Realm }>).detail
      if (detail?.realm) setRealm(detail.realm)
    }
    window.addEventListener("c2a-browser-login", handler as EventListener)
    return () => window.removeEventListener("c2a-browser-login", handler as EventListener)
  }, [])

  useEffect(() => {
    if (!realm) return
    let alive = true
    stop()
    setStatus("正在启动服务器浏览器…")
    setImage(null)
    void fetch("/admin/browser-login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ realm }),
    }).catch(() => {})
    let ticking = false
    timerRef.current = window.setInterval(async () => {
      if (!alive || ticking) return
      ticking = true
      try {
        const shot = await fetch(`/admin/browser-login/screenshot?realm=${realm}`, { credentials: "same-origin" }).then(
          (r) => r.json(),
        )
        if (!alive) return
        if (shot?.image) {
          setImage(shot.image)
          setStatus("请用手机扫码，或在此画面里完成登录")
        }
        const st = await fetch(`/admin/browser-login/status?realm=${realm}`, { credentials: "same-origin" }).then((r) =>
          r.json(),
        )
        if (!alive) return
        if (st && st.running === false && st.ok === true) {
          setStatus("登录成功，已自动建号")
          stop()
          window.dispatchEvent(new Event("codearts2api:refresh-accounts"))
          setTimeout(() => alive && close(), 1200)
        } else if (st && st.running === false && st.ok === false) {
          setStatus(`未完成：${st.message ?? "登录未完成"}`)
          stop()
        }
      } catch {
        // 忽略单次失败，下轮继续
      } finally {
        ticking = false
      }
    }, 1200)
    return () => {
      alive = false
      stop()
    }
  }, [realm, stop, close])

  if (!realm) return null

  const onImageClick = async (event: React.MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current
    if (!img) return
    const rect = img.getBoundingClientRect()
    const x = ((event.clientX - rect.left) / rect.width) * PAGE_W
    const y = ((event.clientY - rect.top) / rect.height) * PAGE_H
    setBusy(true)
    try {
      await fetch("/admin/browser-login/input", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ realm, input: { type: "click", x, y } }),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="登录"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 60,
        background: "rgba(0,0,0,.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        style={{
          background: "var(--c2a-panel, #fff)",
          color: "inherit",
          borderRadius: 12,
          width: 720,
          maxWidth: "96vw",
          maxHeight: "94vh",
          overflow: "auto",
          padding: 16,
          boxShadow: "0 20px 60px rgba(0,0,0,.35)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <strong>登录 {REALM_LABEL[realm]}</strong>
          <button type="button" className="c2a-btn" onClick={close}>
            关闭
          </button>
        </div>
        <p style={{ margin: "8px 0", opacity: 0.8, fontSize: 13 }}>{status}</p>
        <div
          style={{
            background: "#111",
            borderRadius: 8,
            minHeight: 240,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
          }}
        >
          {image ? (
            <img
              ref={imgRef}
              src={`data:image/png;base64,${image}`}
              alt="服务器登录画面"
              onClick={onImageClick}
              style={{ width: "100%", height: "auto", cursor: busy ? "progress" : "pointer", display: "block" }}
            />
          ) : (
            <span style={{ color: "#aaa", padding: 24 }}>正在打开登录页…（首次启动浏览器可能需几秒）</span>
          )}
        </div>
        <p style={{ marginTop: 10, fontSize: 12, opacity: 0.7 }}>
          画面会自动刷新；可直接在上面点「同意并继续」等按钮。若画面模糊或需要输入，可
          <a href={VNC_URL} target="_blank" rel="noreferrer" style={{ marginLeft: 4 }}>
            在新标签用交互窗口打开
          </a>
          。
        </p>
      </div>
    </div>
  )
}
