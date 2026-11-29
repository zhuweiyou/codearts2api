/** @vitest-environment jsdom */
import assert from "node:assert/strict"

import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

let useOverviewData: typeof import("../web/hooks/useOverviewData").useOverviewData

beforeEach(async () => {
  vi.resetModules()
  ;({ useOverviewData } = await import("../web/hooks/useOverviewData"))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function snapshot(id: string) {
  return { generatedAt: id, gateway: {}, accounts: [], balances: {}, models: [], usage: {}, ledger: [], credits: {} }
}

function response(data: unknown) {
  return { ok: true, status: 200, json: async () => data } as Response
}

test("重新进入总览时立即展示上次快照，并在后台刷新", async () => {
  let resolveSecond: (value: Response) => void = () => {}
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(response(snapshot("2026-11-29T00:00:00.000Z")))
    .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)))
  vi.stubGlobal("fetch", fetchMock)

  const first = renderHook(() => useOverviewData(true))
  await waitFor(() => assert.equal(first.result.current.snapshot?.generatedAt, "2026-11-29T00:00:00.000Z"))
  first.unmount()

  const second = renderHook(() => useOverviewData(true))
  assert.equal(second.result.current.snapshot?.generatedAt, "2026-11-29T00:00:00.000Z")
  assert.equal(second.result.current.refreshing, true)
  assert.equal(fetchMock.mock.calls.length, 2)

  await act(async () => resolveSecond(response(snapshot("2026-11-29T00:00:30.000Z"))))
  await waitFor(() => assert.equal(second.result.current.snapshot?.generatedAt, "2026-11-29T00:00:30.000Z"))
  assert.equal(second.result.current.refreshing, false)
})

test("同时挂载的总览共享同一次进行中的请求", async () => {
  let resolveFetch: (value: Response) => void = () => {}
  const fetchMock = vi.fn(() => new Promise((resolve) => (resolveFetch = resolve)))
  vi.stubGlobal("fetch", fetchMock)

  const first = renderHook(() => useOverviewData(true))
  const second = renderHook(() => useOverviewData(true))
  assert.equal(fetchMock.mock.calls.length, 1)

  await act(async () => resolveFetch(response(snapshot("2026-11-29T00:00:00.000Z"))))
  await waitFor(() => assert.equal(first.result.current.snapshot?.generatedAt, "2026-11-29T00:00:00.000Z"))
  assert.equal(second.result.current.snapshot?.generatedAt, "2026-11-29T00:00:00.000Z")
})

test("手动刷新取消旧请求后，刷新提示保持到新请求完成", async () => {
  let oldSignal: AbortSignal | undefined
  let resolveFresh: (value: Response) => void = () => {}
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal
    if (fetchMock.mock.calls.length === 1) {
      oldSignal = signal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
      })
    }
    return new Promise((resolve) => (resolveFresh = resolve))
  })
  vi.stubGlobal("fetch", fetchMock)

  const view = renderHook(() => useOverviewData(true))
  await waitFor(() => assert.ok(oldSignal))
  await act(async () => {
    void view.result.current.refresh()
    await Promise.resolve()
  })

  assert.equal(oldSignal?.aborted, true)
  assert.equal(fetchMock.mock.calls.length, 2)
  assert.equal(view.result.current.refreshing, true)

  await act(async () => resolveFresh(response(snapshot("fresh"))))
  await waitFor(() => assert.equal(view.result.current.snapshot?.generatedAt, "fresh"))
  assert.equal(view.result.current.refreshing, false)
})

test("被取消的旧响应不会写入模块缓存", async () => {
  let oldSignal: AbortSignal | undefined
  let resolveOld: (value: Response) => void = () => {}
  const staleJson = vi.fn(async () => snapshot("stale"))
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    const call = fetchMock.mock.calls.length
    if (call === 1) {
      oldSignal = init?.signal as AbortSignal
      return new Promise((resolve) => (resolveOld = resolve))
    }
    return new Promise(() => {})
  })
  vi.stubGlobal("fetch", fetchMock)

  const first = renderHook(() => useOverviewData(true))
  await waitFor(() => assert.ok(oldSignal))
  await act(async () => {
    void first.result.current.refresh()
    await Promise.resolve()
  })
  assert.equal(oldSignal?.aborted, true)

  await act(async () => {
    resolveOld({ ok: true, status: 200, json: staleJson } as Response)
    await Promise.resolve()
  })
  await waitFor(() => assert.equal(staleJson.mock.calls.length, 1))
  assert.equal(first.result.current.snapshot, null)

  first.unmount()
  const second = renderHook(() => useOverviewData(true))
  assert.equal(second.result.current.snapshot, null)
})

test("离开总览时取消尚未完成的请求", async () => {
  let signal: AbortSignal | undefined
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    signal = init?.signal as AbortSignal
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
    })
  })
  vi.stubGlobal("fetch", fetchMock)

  const view = renderHook(() => useOverviewData(true))
  await waitFor(() => assert.ok(signal))
  view.unmount()
  assert.equal(signal?.aborted, true)
})
