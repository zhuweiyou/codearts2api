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
import { VersionBadge } from "./components/VersionBadge"
import { logout } from "./api/auth"
import { THEMES, useThemeStore } from "./store/theme"

type ViewId = "overview" | "channels" | "callers" | "update"

const NAV: { id: ViewId; label: string; title: string }[] = [
  { id: "overview", label: "总览", title: "网关状态、今日用量、趋势、渠道余额、积分收支、模型分布、自动签到" },
  { id: "channels", label: "渠道管理", title: "各渠道账号、聚合路由、网关、备份与恢复、网络与代理" },
  { id: "callers", label: "调用方", title: "分组白名单、分发 Key、按 Key / 模型的用量与调用记录" },
  { id: "update", label: "版本与更新", title: "当前版本、最新 Release、更新日志与在线更新" },
]

export default function App() {
  const location = useLocation()
  const routeEl = useRoutes(routes)
  const { theme, setTheme } = useThemeStore()
  const showLogout = useAdminAuthVisible()
  useMeasureGutter()

  const [menuOpen, setMenuOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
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
    const startBrowserLogin = async (realm: "today" | "todayintl" | "doubao") => {
      try {
        await fetch("/admin/browser-login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ realm }),
        })
      } finally {
        // 入库完成后刷新账号列表（上游面板读取 account.list）。
        window.dispatchEvent(new Event("codearts2api:refresh-accounts"))
      }
    }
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
      const heading = Array.from(document.querySelectorAll("h1,h2,h3"))
        .map((node) => node.textContent || "")
        .find((text) => text.includes("账号管理"))
      if (label === "网页登录" || label === "浏览器登录") {
        openLoginView()
        return
      }
      if (label === "新建账号" && heading) {
        if (BROWSER_PROVIDERS.test(heading)) {
          openLoginView()
          return
        }
        const matched = COOKIE_BROWSER_REALMS.find(([re]) => re.test(heading))
        if (matched) {
          event.preventDefault()
          event.stopImmediatePropagation()
          openLoginView()
          void startBrowserLogin(matched[1])
        }
      }
    }
    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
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
            <VersionBadge />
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
        <Suspense fallback={<div className="c2a-suspense">加载中…</div>}>{routeEl}</Suspense>
      </main>
      <nav className="c2a-bottom-nav" aria-label="底部导航">
        {NAV.map((item) => (
          <NavLink key={item.id} className="c2a-bottom-nav-item" to={"/" + item.id}>
            {item.label}
          </NavLink>
        ))}
      </nav>
    </div>
  )
}
