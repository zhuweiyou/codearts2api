/**
 * Raccoon (商汤) 余额端点 HTTP 级拦截与 10 分钟缓存节流：
 *
 * 解决上游 dsh-providers-hub 内置后台巡检器每 60s 巡检 / 120s 成功 TTL / 15s 失败重试
 * 持续高频打 `GET https://xiaohuanxiong.com/api/web/points/v1/balance` 导致风控或 502 的问题。
 *
 * 策略：
 * - 按 Authorization Bearer token 维度缓存，默认 TTL 10 分钟（与 CODEARTS2API_CREDITS_CACHE_TTL_MS 同步）；
 * - 失败（非 200 或信封 code !== 0 或网络错误）按失败冷却（默认 5 分钟）缓存，避免 15s/60s 反复重试；
 * - 同一 token 并发请求走单飞去重；
 * - 手动「刷新积分」或签到对账（credits.claimAll / onboarding.claim）通过 AsyncLocalStorage 精确穿透，
 *   不影响后台定时巡检的 10 分钟节流。
 */

import { AsyncLocalStorage } from "node:async_hooks"

import { extractBearerToken } from "../auto-disable/auto-disable-502.service.ts"
import { resolveCreditsCacheTtlMs } from "../credits-cache/credits-cache.service.ts"
import type { FetchInput } from "./proxy-transport.ts"

const RACCOON_BALANCE_PATH = "/api/web/points/v1/balance"
const DEFAULT_FAILURE_TTL_MS = 5 * 60 * 1000

interface CachedHttpBalance {
  at: number
  ok: boolean
  status: number
  statusText: string
  contentType: string
  bodyText: string
}

export interface RaccoonBalanceThrottleOptions {
  ttlMs?: number
  failureTtlMs?: number
  now?: () => number
}

export interface RaccoonBalanceThrottle {
  handle(input: FetchInput, init: RequestInit | undefined, doFetch: () => Promise<Response>): Promise<Response>
  runWithBypass<T>(fn: () => Promise<T>): Promise<T>
  clear(): void
}

/** 判断是否为 Raccoon 余额查询请求（GET https://xiaohuanxiong.com/api/web/points/v1/balance）。 */
export function isRaccoonBalanceRequest(input: FetchInput, init?: RequestInit): boolean {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
  if (method !== "GET") return false
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (!raw) return false
    const parsed = new URL(raw)
    const host = parsed.hostname.toLowerCase()
    if (host !== "xiaohuanxiong.com" && !host.endsWith(".xiaohuanxiong.com")) return false
    return parsed.pathname === RACCOON_BALANCE_PATH
  } catch {
    return false
  }
}

function isEnvelopeOk(status: number, bodyText: string): boolean {
  if (status < 200 || status >= 300) return false
  try {
    const parsed = JSON.parse(bodyText)
    return (
      parsed &&
      typeof parsed === "object" &&
      parsed.code === 0 &&
      parsed.data !== null &&
      typeof parsed.data === "object" &&
      typeof parsed.data.available_points === "number"
    )
  } catch {
    return false
  }
}

function toResponse(entry: CachedHttpBalance): Response {
  return new Response(entry.bodyText, {
    status: entry.status,
    statusText: entry.statusText,
    headers: { "content-type": entry.contentType },
  })
}

export function createRaccoonBalanceThrottle(options: RaccoonBalanceThrottleOptions = {}): RaccoonBalanceThrottle {
  const ttlMs = options.ttlMs ?? resolveCreditsCacheTtlMs()
  const failureTtlMs = options.failureTtlMs ?? Math.min(ttlMs, DEFAULT_FAILURE_TTL_MS)
  const now = options.now ?? (() => Date.now())

  const cache = new Map<string, CachedHttpBalance>()
  const inflight = new Map<string, Promise<CachedHttpBalance>>()
  const bypassStorage = new AsyncLocalStorage<boolean>()

  async function runWithBypass<T>(fn: () => Promise<T>): Promise<T> {
    return bypassStorage.run(true, fn)
  }

  async function handle(
    input: FetchInput,
    init: RequestInit | undefined,
    doFetch: () => Promise<Response>,
  ): Promise<Response> {
    if (!isRaccoonBalanceRequest(input, init)) {
      return doFetch()
    }
    const token = extractBearerToken(input, init)
    if (!token) {
      return doFetch()
    }

    const bypass = bypassStorage.getStore() === true
    const ts = now()
    if (!bypass) {
      const hit = cache.get(token)
      if (hit) {
        const limit = hit.ok ? ttlMs : failureTtlMs
        if (ts - hit.at < limit) {
          return toResponse(hit)
        }
      }
      const pending = inflight.get(token)
      if (pending) {
        return toResponse(await pending)
      }
    }

    const task: Promise<CachedHttpBalance> = (async () => {
      try {
        const response = await doFetch()
        const bodyText = await response.text()
        const contentType = response.headers.get("content-type") || "application/json"
        const entry: CachedHttpBalance = {
          at: now(),
          ok: isEnvelopeOk(response.status, bodyText),
          status: response.status,
          statusText: response.statusText,
          contentType,
          bodyText,
        }
        cache.set(token, entry)
        return entry
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const entry: CachedHttpBalance = {
          at: now(),
          ok: false,
          status: 503,
          statusText: "Service Unavailable",
          contentType: "application/json",
          bodyText: JSON.stringify({ code: -1, message: msg }),
        }
        cache.set(token, entry)
        throw error
      }
    })().finally(() => {
      if (inflight.get(token) === task) inflight.delete(token)
    })

    if (!bypass) inflight.set(token, task)
    return toResponse(await task)
  }

  return {
    handle,
    runWithBypass,
    clear: () => {
      cache.clear()
    },
  }
}
