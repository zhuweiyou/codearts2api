import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { fetchVersionStatus, type VersionStatus } from "../api/version"
import styles from "./VersionBadge.module.less"

type NotesBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string }

function parseNotes(notes: string): NotesBlock[] {
  const blocks: NotesBlock[] = []
  for (const rawLine of notes.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === "") continue
    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2].trim() })
      continue
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line)
    if (bullet) {
      const last = blocks[blocks.length - 1]
      if (last !== undefined && last.kind === "list") {
        last.items.push(bullet[1].trim())
      } else {
        blocks.push({ kind: "list", items: [bullet[1].trim()] })
      }
      continue
    }
    blocks.push({ kind: "paragraph", text: line })
  }
  return blocks
}

function isSafeGithubUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "https:" && parsed.hostname === "github.com"
  } catch {
    return false
  }
}

function formatUpstreamVersion(version: string | null): string {
  if (!version) return "未知"
  return /^\d/.test(version) ? `v${version}` : version
}

function formatTime(value: string | null): string {
  if (!value) return ""
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  const pad = (input: number) => String(input).padStart(2, "0")
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(
    parsed.getMinutes(),
  )}`
}

export function VersionBadge() {
  const [status, setStatus] = useState<VersionStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const [requestError, setRequestError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const idleAbortRef = useRef<AbortController | null>(null)
  const bgAbortRef = useRef<AbortController | null>(null)
  const manualAbortRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    const idleController = new AbortController()
    const bgController = new AbortController()
    idleAbortRef.current = idleController
    bgAbortRef.current = bgController
    const bgSeq = ++requestSeqRef.current

    fetchVersionStatus({ signal: idleController.signal })
      .then((data) => {
        if (!mountedRef.current || idleController.signal.aborted) return
        setStatus((prev) => prev ?? data)
      })
      .catch(() => undefined)

    fetchVersionStatus({ check: true, signal: bgController.signal })
      .then((data) => {
        if (!mountedRef.current || bgController.signal.aborted || bgSeq !== requestSeqRef.current) return
        setStatus(data)
      })
      .catch(() => undefined)

    return () => {
      mountedRef.current = false
      idleController.abort()
      bgController.abort()
      manualAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!open) return
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [open])

  const current = status?.current ?? null
  const latest = status?.latest ?? null
  const hasUpdate = status?.hasUpdate === true
  const notes = useMemo(() => parseNotes(latest?.notes ?? ""), [latest?.notes])

  const releaseHint = useMemo(() => {
    if (requestError) return "检查失败"
    if (!status) return "尚未检查"
    if (status.checkStatus === "error") return "检查失败"
    if (!latest) return "尚未检查"
    if (!current) return "尚未检查"
    if (!current.isRelease) return `开发版对照（最新 v${latest.version}）`
    if (hasUpdate) return `发现新版本 v${latest.version}`
    return `已是最新（v${latest.version}）`
  }, [requestError, status, latest, current, hasUpdate])

  const buttonTitle = useMemo(() => {
    if (!current) return "版本信息与更新日志"
    const parts = [
      `codearts2api ${current.displayVersion}`,
      `${current.upstream.packageName} ${formatUpstreamVersion(current.upstream.version)}`,
    ]
    if (hasUpdate && latest) parts.push(`发现新版本 v${latest.version}`)
    return parts.join(" · ")
  }, [current, hasUpdate, latest])

  const displayError = requestError ?? (status?.checkStatus === "error" && status.checkError ? status.checkError : null)

  const checkNow = useCallback(async () => {
    bgAbortRef.current?.abort()
    manualAbortRef.current?.abort()
    const controller = new AbortController()
    manualAbortRef.current = controller
    const seq = ++requestSeqRef.current
    setChecking(true)
    setRequestError(null)
    try {
      const data = await fetchVersionStatus({ check: true, fresh: true, signal: controller.signal })
      if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return
      setStatus(data)
      setRequestError(null)
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return
      const message =
        error instanceof Error && error.message.trim() !== "" ? error.message.trim() : "请求失败，请稍后再试"
      setRequestError(message)
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) setChecking(false)
    }
  }, [])

  return (
    <>
      <button
        type="button"
        className="c2a-btn c2a-version"
        id="c2a-version"
        title={buttonTitle}
        aria-label={hasUpdate ? "版本信息：发现新版本" : "版本信息"}
        onClick={() => setOpen(true)}
      >
        <span>{current ? current.displayVersion : "…"}</span>
        {hasUpdate ? (
          <span
            className="c2a-version-dot"
            role="img"
            aria-label="发现新版本"
            title="发现新版本"
            data-testid="c2a-version-dot"
          />
        ) : null}
      </button>
      {open ? (
        <div
          className="c2a-overlay c2a-overlay--relay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setOpen(false)
          }}
        >
          <div className="c2a-modal c2a-modal--relay" role="dialog" aria-modal="true" aria-label="版本信息">
            <div className="c2a-modal-head">
              <h3 className="c2a-modal-title">
                版本信息
                <span className="c2a-modal-sub">
                  只读展示当前版本与上游锁定版本，并可只读检查 GitHub Release 新版本。
                </span>
              </h3>
            </div>
            <div className="c2a-modal-body">
              <dl className={styles.info}>
                <dt>codearts2api</dt>
                <dd>
                  {current ? current.displayVersion : "读取中"}
                  {current?.isRelease && current.shortRevision ? `（提交 ${current.shortRevision}）` : ""}
                </dd>
                <dt>{current?.upstream.packageName ?? "dsh-providers-hub"}</dt>
                <dd>
                  {formatUpstreamVersion(current?.upstream.version ?? null)}
                  {current?.upstream.shortCommit ? `（提交 ${current.upstream.shortCommit}）` : ""}
                </dd>
                <dt>最新版本检查</dt>
                <dd>{releaseHint}</dd>
                {status?.checkedAt ? (
                  <>
                    <dt>上次检查</dt>
                    <dd>{formatTime(status.checkedAt)}</dd>
                  </>
                ) : null}
                {latest?.publishedAt ? (
                  <>
                    <dt>发布时间</dt>
                    <dd>{formatTime(latest.publishedAt)}</dd>
                  </>
                ) : null}
              </dl>

              {displayError ? (
                <div className={styles.error} role="alert">
                  检查失败：{displayError}
                </div>
              ) : null}

              {latest && isSafeGithubUrl(latest.htmlUrl) ? (
                <p className={styles.linkRow}>
                  <a href={latest.htmlUrl} target="_blank" rel="noopener noreferrer">
                    在 GitHub 查看
                  </a>
                </p>
              ) : null}

              {latest ? (
                <div className={styles.notes}>
                  {notes.length === 0 ? (
                    <p className={styles.empty}>该版本没有更新日志。</p>
                  ) : (
                    notes.map((block, index) => {
                      if (block.kind === "heading") {
                        const Tag = (block.level === 1 ? "h4" : block.level === 2 ? "h5" : "h6") as "h4" | "h5" | "h6"
                        return <Tag key={index}>{block.text}</Tag>
                      }
                      if (block.kind === "list") {
                        return (
                          <ul key={index}>
                            {block.items.map((item, itemIndex) => (
                              <li key={itemIndex}>{item}</li>
                            ))}
                          </ul>
                        )
                      }
                      return <p key={index}>{block.text}</p>
                    })
                  )}
                </div>
              ) : null}

              <p className={styles.hint}>
                本功能只读：不下载、不自动更新。如需升级到新版本，请自行执行
                <code>docker pull ghcr.io/zhuweiyou/codearts2api:latest</code> 后重建容器。
              </p>
            </div>
            <div className="c2a-modal-foot">
              <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => setOpen(false)}>
                关闭
              </button>
              <button type="button" className="c2a-btn c2a-btn--primary" onClick={checkNow} disabled={checking}>
                {checking ? "检查中…" : "检查更新"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
