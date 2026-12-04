import { useEffect, useState } from "react"

import {
  applyUpdate,
  applyUpstream,
  checkForUpdates,
  checkUpstream,
  getUpdateStatus,
  getUpstreamStatus,
  saveUpdateBranch,
  saveUpdateProxy,
  UPDATE_STATUS_EVENT,
  type UpdatePhase,
  type UpdateState,
  type UpstreamState,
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
  const [branch, setBranch] = useState("deploy/trae-member-production")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const [trackingApply, setTrackingApply] = useState(false)
  const [upstream, setUpstream] = useState<UpstreamState | null>(null)
  const [upstreamBusy, setUpstreamBusy] = useState("")
  const [upstreamError, setUpstreamError] = useState("")
  const [trackingUpstream, setTrackingUpstream] = useState(false)

  useEffect(() => {
    let alive = true
    void getUpdateStatus().then(
      (value) => {
        if (!alive) return
        setState(value)
        setProxy(value.proxy)
        if (value.appBranch) setBranch(value.appBranch)
      },
      (reason) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      },
    )
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    let alive = true
    void getUpstreamStatus().then(
      (value) => {
        if (alive) setUpstream(value)
      },
      (reason) => {
        if (alive) setUpstreamError(reason instanceof Error ? reason.message : String(reason))
      },
    )
    return () => {
      alive = false
    }
  }, [])

  async function runUpstream(name: string, action: () => Promise<UpstreamState>) {
    setUpstreamBusy(name)
    setUpstreamError("")
    try {
      const value = await action()
      setUpstream(value)
      window.dispatchEvent(new Event(UPDATE_STATUS_EVENT))
      return value
    } catch (reason) {
      setUpstreamError(reason instanceof Error ? reason.message : String(reason))
      return undefined
    } finally {
      setUpstreamBusy("")
    }
  }

  async function run(name: string, action: () => Promise<UpdateState>) {
    setBusy(name)
    setError("")
    try {
      const value = await action()
      setState(value)
      setProxy(value.proxy)
      if (value.appBranch) setBranch(value.appBranch)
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
  const upstreamPhase = upstream?.phase ?? "idle"
  const upstreamWorking = upstreamBusy !== "" || trackingUpstream || BUSY_PHASES.includes(upstreamPhase)
  const latestApp = state?.latestApp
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
          if (value.appBranch) setBranch(value.appBranch)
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

  useEffect(() => {
    if (!upstreamBusy && !trackingUpstream && !BUSY_PHASES.includes(upstreamPhase)) return
    let alive = true
    const timer = window.setInterval(() => {
      void getUpstreamStatus().then(
        (value) => {
          if (!alive) return
          setUpstream(value)
          if (trackingUpstream && ["ready", "success", "failed"].includes(value.phase)) {
            setTrackingUpstream(false)
          }
        },
        () => {},
      )
    }, 2000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [upstreamBusy, trackingUpstream, upstreamPhase])

  return (
    <section className="c2a-view" id="c2a-view-update" data-view="update">
      <div className="c2a-page" data-c2a-page="update">
        <div className="c2a-page-head">
          <div>
            <h1 className="c2a-page-title">版本与更新</h1>
            <p className="c2a-page-sub">
              分两条独立轨更新：应用轨整包更新（来自你的 fork），上游轨只更新 dsh-providers-hub 渠道依赖。
            </p>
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
                  <span className={styles.label}>fork 分支最新提交</span>
                  <strong className={styles.version}>{latestApp ? latestApp.shortSha : "尚未检查"}</strong>
                  <span className={styles.muted}>
                    {state.appBranch || "—"} · {state.updateAvailable ? "有新提交可用" : "已是最新"}
                  </span>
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
                    <h2>分支最新提交</h2>
                    <p className={styles.muted}>
                      {latestApp
                        ? `${latestApp.shortSha}${latestApp.date ? ` · ${new Date(latestApp.date).toLocaleString("zh-CN")}` : ""}`
                        : "尚未检查"}
                    </p>
                  </div>
                  {latestApp ? (
                    <a
                      className="c2a-btn"
                      href={`https://github.com/2384418321/codearts2api/commit/${latestApp.sha}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      GitHub 提交
                    </a>
                  ) : null}
                </div>
                {latestApp?.message ? (
                  <pre className={styles.notes}>{latestApp.message}</pre>
                ) : (
                  <p className={styles.muted}>检查更新后，这里会显示 fork 分支 HEAD 的最新提交说明。</p>
                )}
              </article>

              <article className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h2>上游渠道更新（dsh-providers-hub）</h2>
                    <p className={styles.muted}>
                      只更新上游渠道依赖并重建，不动本仓库代码；补丁冲突或构建失败会中止，不切换。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="c2a-btn"
                    onClick={() => void runUpstream("check", checkUpstream)}
                    disabled={upstreamWorking}
                    aria-busy={upstreamBusy === "check"}
                  >
                    {upstreamBusy === "check" || upstreamPhase === "checking" ? "正在检查…" : "检查上游"}
                  </button>
                </div>
                <div className={styles.versionGrid}>
                  <article className={styles.card}>
                    <span className={styles.label}>当前上游提交</span>
                    <strong className={styles.version}>
                      {upstream?.currentUpstream ? upstream.currentUpstream.slice(0, 12) : "未知"}
                    </strong>
                    <span className={styles.muted}>package.json 锁定的 commit</span>
                  </article>
                  <article className={styles.card}>
                    <span className={styles.label}>上游最新提交</span>
                    <strong className={styles.version}>
                      {upstream?.latestUpstream ? upstream.latestUpstream.shortSha : "尚未检查"}
                    </strong>
                    <span className={styles.muted}>
                      {upstream?.upstreamUpdateAvailable ? "有可更新的上游提交" : "上游已是最新"}
                    </span>
                  </article>
                  <article className={styles.card}>
                    <span className={styles.label}>上游更新状态</span>
                    <strong className={styles.status} data-phase={upstreamPhase}>
                      {PHASE_LABELS[upstreamPhase]}
                    </strong>
                    <span className={styles.muted}>
                      {upstream?.message || "点击“检查上游”获取 iJetLi/dsh-providers-hub master 最新提交"}
                    </span>
                  </article>
                </div>
                {upstreamError ? (
                  <div className="c2a-callout" data-tone="err" role="alert">
                    <strong>上游更新失败</strong>
                    <span>{upstreamError}</span>
                  </div>
                ) : null}
                <button
                  type="button"
                  className="c2a-btn c2a-btn--primary"
                  disabled={!upstream?.upstreamUpdateAvailable || !state.sourceUpdateSupported || upstreamWorking}
                  onClick={() => {
                    if (!upstream?.latestUpstream) return
                    if (!window.confirm(`确认把上游更新到 ${upstream.latestUpstream.shortSha}？服务将在更新期间短暂重启。`))
                      return
                    setTrackingUpstream(true)
                    void runUpstream("apply", applyUpstream)
                  }}
                >
                  {upstreamPhase === "applying"
                    ? "正在更新…"
                    : upstream?.upstreamUpdateAvailable
                      ? `更新上游到 ${upstream.latestUpstream?.shortSha ?? ""}`
                      : "上游无需更新"}
                </button>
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
                <h2>应用更新（跟随 fork 分支 HEAD）</h2>
                <p className={`c2a-hint ${styles.hint}`}>
                  更新会在独立目录 clone 你 fork 的指定分支、安装依赖并构建，成功后由部署 Hook 切换版本并重启；失败自动回滚。
                </p>
                <form
                  onSubmit={(event) => {
                    event.preventDefault()
                    void run("branch", () => saveUpdateBranch(branch))
                  }}
                >
                  <label className="c2a-field" htmlFor="update-branch">
                    <span className="c2a-label">跟随分支</span>
                    <input
                      id="update-branch"
                      className="c2a-input"
                      value={branch}
                      onChange={(event) => setBranch(event.target.value)}
                      placeholder="deploy/trae-member-production"
                      disabled={working}
                    />
                  </label>
                  <button type="submit" className="c2a-btn" disabled={working}>
                    {busy === "branch" ? "正在保存…" : "保存分支"}
                  </button>
                </form>
                <button
                  type="button"
                  className="c2a-btn c2a-btn--primary"
                  disabled={!state.updateAvailable || !state.sourceUpdateSupported || working}
                  onClick={() => {
                    if (!latestApp) return
                    if (!window.confirm(`确认更新到 ${state.appBranch}@${latestApp.shortSha}？服务将在更新期间短暂重启。`))
                      return
                    setTrackingApply(true)
                    void run("apply", applyUpdate)
                  }}
                >
                  {phase === "applying"
                    ? "正在更新…"
                    : latestApp && state.updateAvailable
                      ? `更新到 ${latestApp.shortSha}`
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
