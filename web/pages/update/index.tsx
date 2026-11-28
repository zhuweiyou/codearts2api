import { useEffect, useState } from "react"

import {
  applyUpdate,
  checkForUpdates,
  getUpdateStatus,
  saveUpdateProxy,
  UPDATE_STATUS_EVENT,
  type UpdatePhase,
  type UpdateState,
} from "../../api/update"
import styles from "./index.module.less"

const PHASE_LABELS: Record<UpdatePhase, string> = {
  idle: "空闲",
  checking: "正在检查",
  downloading: "正在下载",
  building: "正在构建",
  applying: "正在切换并重启",
  ready: "等待手动切换",
  success: "更新成功",
  failed: "更新失败",
}

const BUSY_PHASES: UpdatePhase[] = ["checking", "downloading", "building", "applying"]

export default function UpdatePage() {
  const [state, setState] = useState<UpdateState | null>(null)
  const [proxy, setProxy] = useState("https://gh-proxy.com/")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const [trackingApply, setTrackingApply] = useState(false)

  useEffect(() => {
    let alive = true
    void getUpdateStatus().then(
      (value) => {
        if (!alive) return
        setState(value)
        setProxy(value.proxy)
      },
      (reason) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      },
    )
    return () => {
      alive = false
    }
  }, [])

  async function run(name: string, action: () => Promise<UpdateState>) {
    setBusy(name)
    setError("")
    try {
      const value = await action()
      setState(value)
      setProxy(value.proxy)
      window.dispatchEvent(new Event(UPDATE_STATUS_EVENT))
      return value
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return undefined
    } finally {
      setBusy("")
    }
  }

  const phase = state?.phase ?? "idle"
  const working = busy !== "" || trackingApply || BUSY_PHASES.includes(phase)
  const latest = state?.latest
  const displayedError = error || state?.error || ""

  useEffect(() => {
    if (!busy && !trackingApply && !BUSY_PHASES.includes(phase)) return
    let alive = true
    const timer = window.setInterval(() => {
      void getUpdateStatus().then(
        (value) => {
          if (!alive) return
          setState(value)
          setProxy(value.proxy)
          if (trackingApply && ["ready", "success", "failed"].includes(value.phase)) {
            setTrackingApply(false)
            setError("")
          }
          window.dispatchEvent(new Event(UPDATE_STATUS_EVENT))
        },
        () => {},
      )
    }, 2000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [busy, phase, trackingApply])

  return (
    <section className="c2a-view" id="c2a-view-update" data-view="update" role="tabpanel" aria-label="版本与更新">
      <div className="c2a-page" data-c2a-page="update">
        <div className="c2a-page-head">
          <div>
            <h1 className="c2a-page-title">版本与更新</h1>
            <p className="c2a-page-sub">检查 GitHub Release、查看更新日志，并通过代理安全更新源码部署。</p>
          </div>
          <div className="c2a-page-actions">
            <button
              type="button"
              className="c2a-btn"
              onClick={() => void run("check", checkForUpdates)}
              disabled={working}
              aria-busy={busy === "check"}
            >
              {busy === "check" || phase === "checking" ? "正在检查…" : "检查更新"}
            </button>
          </div>
        </div>

        {displayedError ? (
          <div className="c2a-callout" data-tone="err" role="alert">
            <strong>{state?.error && !error ? "更新失败" : "操作失败"}</strong>
            <span>{displayedError}</span>
          </div>
        ) : null}

        {!state && !error ? <div className={styles.empty}>正在读取版本信息…</div> : null}

        {state ? (
          <div className={styles.layout}>
            <div className={styles.main}>
              <div className={styles.versionGrid}>
                <article className={styles.card}>
                  <span className={styles.label}>当前版本</span>
                  <strong className={styles.version}>v{state.currentVersion}</strong>
                  <span className={styles.muted}>正在运行的构建版本</span>
                </article>
                <article className={styles.card}>
                  <span className={styles.label}>最新版本</span>
                  <strong className={styles.version}>{latest ? `v${latest.version}` : "尚未检查"}</strong>
                  <span className={styles.muted}>{state.updateAvailable ? "有新版本可用" : "当前已是最新版本"}</span>
                </article>
                <article className={styles.card}>
                  <span className={styles.label}>更新状态</span>
                  <strong className={styles.status} data-phase={phase}>
                    {PHASE_LABELS[phase]}
                  </strong>
                  <span className={styles.muted}>{state.message || "点击“检查更新”获取最新 Release"}</span>
                </article>
              </div>

              <article className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h2>更新日志</h2>
                    <p className={styles.muted}>
                      {latest?.name || "暂无 Release"}
                      {latest?.publishedAt ? ` · ${new Date(latest.publishedAt).toLocaleString("zh-CN")}` : ""}
                    </p>
                  </div>
                  {latest?.url ? (
                    <a className="c2a-btn" href={latest.url} target="_blank" rel="noreferrer">
                      GitHub Release
                    </a>
                  ) : null}
                </div>
                {latest?.body ? (
                  <pre className={styles.notes}>{latest.body}</pre>
                ) : (
                  <p className={styles.muted}>检查更新后，这里会显示最新版本的发布说明。</p>
                )}
              </article>

              {!state.sourceUpdateSupported ? (
                <div className="c2a-callout" data-tone="warn">
                  <strong>当前是容器镜像或运行时目录</strong>
                  <span>源码在线更新需要完整源码、pnpm 与构建工具。请拉取新镜像或按 README 手动升级。</span>
                </div>
              ) : null}
            </div>

            <aside className={styles.side}>
              <form
                className={styles.card}
                onSubmit={(event) => {
                  event.preventDefault()
                  void run("proxy", () => saveUpdateProxy(proxy))
                }}
              >
                <h2>更新代理</h2>
                <label className="c2a-field" htmlFor="update-proxy">
                  <span className="c2a-label">更新代理</span>
                  <input
                    id="update-proxy"
                    className="c2a-input"
                    value={proxy}
                    onChange={(event) => setProxy(event.target.value)}
                    placeholder="https://gh-proxy.com/"
                    disabled={working}
                  />
                </label>
                <p className={`c2a-hint ${styles.hint}`}>
                  默认使用 https://gh-proxy.com/ 。GitHub API、Git 克隆及上游 Git 依赖都会通过该代理。
                </p>
                <button type="submit" className="c2a-btn c2a-btn--primary" disabled={working}>
                  {busy === "proxy" ? "正在保存…" : "保存代理"}
                </button>
              </form>

              <article className={styles.card}>
                <h2>应用更新</h2>
                <p className={`c2a-hint ${styles.hint}`}>
                  更新会在独立目录下载、安装依赖并构建。成功后由部署 Hook
                  切换版本、重启服务并进行健康检查；失败会自动回滚。
                </p>
                <button
                  type="button"
                  className="c2a-btn c2a-btn--primary"
                  disabled={!state.updateAvailable || !state.sourceUpdateSupported || working}
                  onClick={() => {
                    if (!latest) return
                    if (!window.confirm(`确认更新到 v${latest.version}？服务将在更新期间短暂重启。`)) return
                    setTrackingApply(true)
                    void run("apply", applyUpdate)
                  }}
                >
                  {phase === "applying"
                    ? "正在更新…"
                    : latest && state.updateAvailable
                      ? `更新到 v${latest.version}`
                      : "当前无需更新"}
                </button>
                {state.checkedAt ? (
                  <p className={`c2a-hint ${styles.hint}`}>
                    上次检查：{new Date(state.checkedAt).toLocaleString("zh-CN")}
                  </p>
                ) : null}
              </article>
            </aside>
          </div>
        ) : null}
      </div>
    </section>
  )
}
