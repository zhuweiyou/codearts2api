import { useCallback, useEffect, useRef, useState } from "react"

import { ago } from "../utils/time"

const API = "/admin/dashboard/api"
const REFRESH_MS = 30000
const MIN_REFRESH_MS = 600

let cachedSnapshot: any = null
let inflight: { controller: AbortController; promise: Promise<any>; fresh: boolean } | null = null
// 多个组件共享同一次快照请求；只有「最后一个订阅者」卸载时才允许 abort，避免误伤他人请求。
let subscribers = 0

function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError"
}

function requestSnapshot(fresh: boolean): Promise<any> {
  if (inflight && (!fresh || inflight.fresh)) return inflight.promise
  inflight?.controller.abort()

  const controller = new AbortController()
  const promise = (async () => {
    const res = await fetch(API + (fresh ? "?fresh=1" : ""), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error("HTTP " + res.status)
    const data = await res.json()
    if (!controller.signal.aborted) cachedSnapshot = data
    return data
  })().finally(() => {
    if (inflight?.promise === promise) inflight = null
  })
  inflight = { controller, promise, fresh }
  return promise
}

function cancelSnapshotRequest() {
  // 仍有其它订阅者时不要 abort（共享请求，误伤会导致别的面板刷新失败）。
  if (subscribers > 0) return
  inflight?.controller.abort()
  inflight = null
}

function summaryOf(data: any) {
  return "快照 " + ago(data.generatedAt) + " · 每 30 秒自动刷新 · 余额最多缓存 5 分钟，数据全部读本机文件"
}

export function useOverviewData(active: boolean) {
  const [snapshot, setSnapshot] = useState<any>(cachedSnapshot)
  const [summary, setSummary] = useState(cachedSnapshot ? summaryOf(cachedSnapshot) : "加载中…")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(active)
  const timer = useRef<number | null>(null)
  const activeRef = useRef(active)
  const snapshotRef = useRef(snapshot)
  const requestId = useRef(0)
  activeRef.current = active
  snapshotRef.current = snapshot

  const load = useCallback(async (fresh: boolean) => {
    const id = ++requestId.current
    setRefreshing(true)
    try {
      const data = await requestSnapshot(fresh)
      if (!activeRef.current || requestId.current !== id) return
      setSnapshot(data)
      setError(null)
      setSummary(summaryOf(data))
    } catch (err: any) {
      if (isAbort(err) || !activeRef.current || requestId.current !== id) return
      const message = String(err?.message ?? err)
      setError(message)
      setSummary(snapshotRef.current ? "刷新失败：" + message + " · 显示上次快照" : "加载失败：" + message)
    } finally {
      if (activeRef.current && requestId.current === id) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    subscribers += 1
    void load(false)
    if (timer.current === null) {
      timer.current = window.setInterval(() => {
        if (document.visibilityState === "visible" && activeRef.current) void load(false)
      }, REFRESH_MS)
    }
    return () => {
      subscribers = Math.max(0, subscribers - 1)
      if (timer.current !== null) {
        clearInterval(timer.current)
        timer.current = null
      }
      cancelSnapshotRequest()
    }
  }, [active, load])

  async function refresh() {
    setBusy(true)
    const startedAt = Date.now()
    try {
      await load(true)
    } finally {
      const remaining = MIN_REFRESH_MS - (Date.now() - startedAt)
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
      setBusy(false)
    }
  }

  return { snapshot, summary, error, busy, refreshing, refresh }
}
