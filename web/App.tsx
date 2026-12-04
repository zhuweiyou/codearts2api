/**
 * /admin 外壳（React Router 显式路由，basename=/admin）。
 * 全局状态用 zustand（store/theme），横切逻辑抽成 hooks；路由表见 ./routes.tsx。
 */
import clsx from "clsx"
import { Suspense, useEffect, useRef, useState } from "react"
import { Link, NavLink, useLocation, useRoutes } from "react-router-dom"

import { routes } from "./routes"

import { useAdminAuthVisible } from "./hooks/useAdminAuthVisible"
import { useMeasureGutter } from "./hooks/useMeasureGutter"
import { OAuthRelayFix } from "./components/OAuthRelayFix"
import { BrowserLoginPanel } from "./components/BrowserLoginPanel"
import { AccountNotesPanel } from "./components/AccountNotesPanel"
import { AccountUsageToday } from "./components/AccountUsageToday"

import { logout } from "./api/auth"
import { THEMES, useThemeStore } from "./store/theme"

type ViewId = "overview" | "channels" | "callers"

const NAV: { id: ViewId; label: string; title: string }[] = [
  { id: "overview", label: "总览", title: "网关状态、今日用量、趋势、渠道余额、积分收支、模型分布、自动签到" },
  { id: "channels", label: "渠道管理", title: "各渠道账号、聚合路由、网关、备份与恢复、网络与代理" },
  { id: "callers", label: "调用方", title: "分组白名单、分发 Key、按 Key / 模型的用量与调用记录" },
]

export default function App() {
  const location = useLocation()
  const routeEl = useRoutes(routes)
  const { theme, setTheme } = useThemeStore()
  const showLogout = useAdminAuthVisible()
  useMeasureGutter()

  const [menuOpen, setMenuOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  // 登录成功等事件触发软刷新：重挂载路由页以重新拉取账号/积分。
  useEffect(() => {
    const onRefresh = () => setRefreshKey((k) => k + 1)
    window.addEventListener("codearts2api:refresh-accounts", onRefresh)
    return () => window.removeEventListener("codearts2api:refresh-accounts", onRefresh)
  }, [])
  const themeWrapRef = useRef<HTMLSpanElement | null>(null)
  const actionsRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLButtonElement | null>(null)

  const seg = location.pathname.replace(/^\//, "").split("/")[0]
  const view: ViewId = NAV.find((item) => item.id === seg)?.id ?? "overview"

  useEffect(() => {
    document.documentElement.setAttribute("data-c2a-view", view)
    const label = NAV.find((n) => n.id === view)?.label
    document.title = (label ? label + " · " : "") + "codearts2api"
    setMenuOpen(false)
    setMobileMenuOpen(false)
  }, [view, location.pathname])

  // 上游「网页登录」按钮只负责在服务器开浏览器，不会打开查看入口；
  // 这里在用户点击的同一手势内自动新开受会话保护的 noVNC 标签，免手动找窗口。
  useEffect(() => {
    // 浏览器登录类渠道（服务器起 Chromium）：会话中「新建账号 / 网页登录」都应自动
    // 打开受保护的 noVNC 登录窗口；回调式渠道（登录页在用户自己浏览器）不受影响。
    const BROWSER_PROVIDERS = /百智云|超级麦吉|MagiCrew|MonkeyCode|Marvis|ZCode/
    // 需要「服务端浏览器读 Cookie」的渠道：上游只支持粘贴 Cookie，这里改为点一下即可。
    const COOKIE_BROWSER_REALMS: Array<[RegExp, "today" | "todayintl" | "doubao"]> = [
      [/Today\s*\(国内版\)/, "today"],
      [/Today\s*\(国际版\)/, "todayintl"],
      [/豆包/, "doubao"],
    ]
    const openLoginView = () =>
      window.open("/admin/login-view/vnc.html?autoconnect=true&path=admin/login-view/", "_blank", "noopener")
    const onClick = (event: MouseEvent) => {
      // 所有指向 /admin/login-view/（noVNC）的链接一律新标签打开，绝不在当前后台标签跳转；
      // OAuth 回调类渠道不经过这里（它们的登录页在用户自己浏览器打开，需同页回调）。
      const anchor = (event.target as HTMLElement | null)?.closest?.("a") as HTMLAnchorElement | null
      if (anchor && anchor.href.includes("/admin/login-view/")) {
        event.preventDefault()
        window.open(anchor.href, "_blank", "noopener")
        return
      }
      const btn = (event.target as HTMLElement | null)?.closest?.("button")
      if (!btn) return
      const label = (btn.textContent || "").replace(/\s+/g, "")
      const heading = deepAll("h1,h2,h3")
        .map((node) => node.textContent || "")
        .find((text) => text.includes("账号管理"))
      if (label === "网页登录" || label === "浏览器登录") {
        openLoginView()
        return
      }
      if (label.includes("新建账号") && heading) {
        if (BROWSER_PROVIDERS.test(heading)) {
          openLoginView()
          return
        }
        const matched = COOKIE_BROWSER_REALMS.find(([re]) => re.test(heading))
        if (matched) {
          event.preventDefault()
          event.stopImmediatePropagation()
          // 内嵌画面扫码，无需 VNC；面板内部自行启动后端登录并轮询截图。
          window.dispatchEvent(new CustomEvent("c2a-browser-login", { detail: { realm: matched[1] } }))
        }
      }
    }
    document.addEventListener("click", onClick, true)

    // 豆包/今日：上游点「新建账号」后弹出「粘贴 Cookie 登录」对话框。此处监测到该对话框
    // 出现即自动接管：关闭它并转成内嵌登录画面，用户无需 F12/粘贴。
    // 上游面板渲染在 shadow DOM 内，document.querySelector 穿不透；深度遍历所有 shadowRoot。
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
    const seenDialogs = new WeakSet<Element>()
    const observer = new MutationObserver(() => {
      // 以「粘贴框 textarea」为特征识别上游粘贴弹窗（不依赖标题标签/按钮文案）。
      for (const ta of deepAll("textarea")) {
        const ph = ta.getAttribute("placeholder") || ""
        if (!/session_token|cURL|粘贴到这里|Cookie/i.test(ph)) continue
        let container: HTMLElement | null = ta as HTMLElement
        for (let i = 0; i < 8 && container?.parentElement; i += 1) {
          container = container.parentElement
          const cls = container.className?.toString() ?? ""
          if (container.getAttribute("role") === "dialog" || /modal|dialog/i.test(cls)) break
        }
        const box = (container ?? ta) as HTMLElement
        const scope = box.textContent || ""
        const realm: "today" | "todayintl" | "doubao" | undefined = /豆包/.test(scope)
          ? "doubao"
          : /Today\s*[（(]国际版/.test(scope)
            ? "todayintl"
            : /Today|todayai|session_token/.test(scope)
              ? "today"
              : undefined
        // 面板只开一次；「取消」可能晚于 textarea 挂载，重试点击直到关掉上游弹窗。
        if (!seenDialogs.has(box)) {
          seenDialogs.add(box)
          if (realm) window.dispatchEvent(new CustomEvent("c2a-browser-login", { detail: { realm } }))
        }
        const root = ta.getRootNode()
        const cancel = deepAll("button").find((b) => /取消/.test(b.textContent || "") && b.getRootNode() === root)
        if (cancel) {
          ;(cancel as HTMLElement).click()
          break
        }
      }
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["placeholder"],
    })

    return () => {
      document.removeEventListener("click", onClick, true)
      observer.disconnect()
    }
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (event: MouseEvent) => {
      if (themeWrapRef.current && !themeWrapRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener("mousedown", onDown, true)
    return () => document.removeEventListener("mousedown", onDown, true)
  }, [menuOpen])

  useEffect(() => {
    if (!mobileMenuOpen) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (actionsRef.current?.contains(target) || moreRef.current?.contains(target)) return
      setMobileMenuOpen(false)
      setMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      setMobileMenuOpen(false)
      setMenuOpen(false)
      moreRef.current?.focus()
    }
    document.addEventListener("mousedown", onDown, true)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDown, true)
      document.removeEventListener("keydown", onKey)
    }
  }, [mobileMenuOpen])

  const themeMeta = THEMES.find((item) => item.id === theme) ?? THEMES[0]

  return (
    <div className="c2a-app">
      <header className="c2a-topbar">
        <div className="c2a-topbar-inner">
          <Link className="c2a-brand" to="/overview" aria-label="codearts2api 总览">
            <span className="c2a-brand-mark" aria-hidden="true"></span>
            <span className="c2a-brand-text">codearts2api</span>
          </Link>
          <nav className="c2a-nav" id="c2a-nav" aria-label="主导航">
            {NAV.map((item) => (
              <NavLink key={item.id} className="c2a-nav-item" data-nav={item.id} title={item.title} to={"/" + item.id}>
                {item.label}
              </NavLink>
            ))}
          </nav>
          <button
            ref={moreRef}
            type="button"
            className="c2a-btn c2a-icon-btn c2a-more-btn"
            aria-label="更多操作"
            aria-controls="c2a-actions"
            aria-expanded={mobileMenuOpen ? "true" : "false"}
            onClick={() => {
              setMobileMenuOpen((value) => !value)
              setMenuOpen(false)
            }}
          >
            ⋯
          </button>
          <div
            ref={actionsRef}
            className={clsx("c2a-actions", mobileMenuOpen && "c2a-actions--open")}
            id="c2a-actions"
            aria-label="后台操作"
          >
            <OAuthRelayFix />
            <a
              className="c2a-btn"
              href="/admin/login-view/vnc.html?autoconnect=true&path=admin/login-view/"
              target="_blank"
              rel="noreferrer"
              title="在浏览器里打开服务器上的登录窗口，完成扫码/授权"
            >
              登录窗口
            </a>
            <span ref={themeWrapRef} className="c2a-inline-flex">
              <button
                type="button"
                className="c2a-btn c2a-icon-btn"
                id="c2a-theme"
                aria-haspopup="menu"
                aria-expanded={menuOpen ? "true" : "false"}
                aria-label="切换主题"
                title={"主题：" + themeMeta.label}
                onClick={() => setMenuOpen((value) => !value)}
              >
                {themeMeta.icon}
              </button>
              {menuOpen ? (
                <div className="c2a-menu" role="menu">
                  {THEMES.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="c2a-menu-item"
                      role="menuitemradio"
                      aria-checked={item.id === theme ? "true" : "false"}
                      onClick={() => {
                        setTheme(item.id)
                        setMenuOpen(false)
                      }}
                    >
                      {item.icon + "  " + item.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
            {showLogout ? (
              <button
                type="button"
                className="c2a-btn c2a-btn--ghost"
                id="c2a-logout"
                title="退出管理后台"
                onClick={async () => {
                  await logout()
                  window.location.assign("/admin/login")
                }}
              >
                退出
              </button>
            ) : null}
          </div>
        </div>
      </header>
      <main className="c2a-main">
        <Suspense key={refreshKey} fallback={<div className="c2a-suspense">加载中…</div>}>
          {routeEl}
        </Suspense>
      </main>
      <nav className="c2a-bottom-nav" aria-label="底部导航">
        {NAV.map((item) => (
          <NavLink key={item.id} className="c2a-bottom-nav-item" to={"/" + item.id}>
            {item.label}
          </NavLink>
        ))}
      </nav>
      <BrowserLoginPanel />
      <AccountNotesPanel />
      <AccountUsageToday />
    </div>
  )
}
