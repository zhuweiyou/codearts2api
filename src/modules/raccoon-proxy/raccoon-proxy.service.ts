/**
 * Raccoon (商汤) 代理池服务：
 * - 管理多代理配置、持久化（<home>/raccoon-proxy-pool.json，权限 0600）；
 * - 支持三种策略：按账号均衡（每个 IP 自动均衡账号）、按请求轮询、按请求随机；
 * - 支持为单个账号单独绑定 1 个或多个指定 IP；
 * - 支持「IP 不可用时自动均衡到其他可用 IP」开关（rebalanceOnFailure）；
 * - 仅拦截发往 xiaohuanxiong.com 的请求，不影响任何其他渠道。
 */

import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"
import { extractBearerToken } from "../auto-disable/auto-disable-502.service.ts"
import {
  fetchViaProxy,
  maskProxyUrl,
  parseProxyUrl,
  type FetchInput,
  type ParsedProxyUrl,
  type ProxyTransportOptions,
} from "./proxy-transport.ts"
import { createRaccoonBalanceThrottle } from "./raccoon-balance-throttle.ts"

export type ProxyStrategy = "account-balanced" | "round-robin" | "random"

export interface RaccoonProxyEntry {
  id: string
  url: string
  name: string
  enabled: boolean
  createdAt: string
}

export interface RaccoonProxyPoolConfig {
  enabled: boolean
  strategy: ProxyStrategy
  fallbackDirect: boolean
  /** IP 停用或冷却不可用时，是否允许受影响账号自动均衡到其他健康 IP。 */
  rebalanceOnFailure: boolean
  cooldownMs: number
  proxies: RaccoonProxyEntry[]
  /** 账号单独绑定的代理 ID 列表：accountId -> proxyId[]（空数组或未配置表示自动均衡）。 */
  accountBindings: Record<string, string[]>
}

export interface RaccoonProxyHealth {
  consecutiveFailures: number
  cooldownUntil: number
  successCount: number
  failureCount: number
  lastLatencyMs: number | null
  lastCheckedAt: string | null
  lastError: string | null
  lastSuccessAt: number
  /** 记录该 IP 下各账号最近的成功/失败状态；failures 用于限制「单账号偶发异常」的豁免次数。 */
  accountStates: Record<string, { ok: boolean; at: number; failures: number }>
}

export interface AssignedAccountRef {
  accountId: string
  nickname: string
  bound: boolean
  rebalanced: boolean
}

export interface RaccoonProxyView {
  id: string
  url: string
  name: string
  enabled: boolean
  createdAt: string
  healthy: boolean
  cooldownLeftMs: number
  consecutiveFailures: number
  successCount: number
  failureCount: number
  lastLatencyMs: number | null
  lastCheckedAt: string | null
  lastError: string | null
  assignedAccounts: AssignedAccountRef[]
}

export type AccountAssignmentMode = "bound" | "auto" | "rebalanced" | "direct" | "unavailable"

export interface RaccoonAccountBindingView {
  accountId: string
  nickname: string
  enabled: boolean
  boundProxyIds: string[]
  effectiveProxyId: string | null
  effectiveProxyLabel: string
  mode: AccountAssignmentMode
}

export interface RaccoonProxyPoolStatus {
  enabled: boolean
  strategy: ProxyStrategy
  fallbackDirect: boolean
  rebalanceOnFailure: boolean
  cooldownMs: number
  summary: {
    total: number
    enabled: number
    healthy: number
  }
  proxies: RaccoonProxyView[]
  accounts: RaccoonAccountBindingView[]
}

interface RaccoonAccountRecord {
  id: string
  nickname: string
  enabled: boolean
  credentialRef?: string
}

const FILE_NAME = "raccoon-proxy-pool.json"
const DEFAULT_COOLDOWN_MS = 60_000
const MIN_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_MS = 3_600_000
const DEFAULT_PROBE_URL = "https://xiaohuanxiong.com/"
const PROBE_TIMEOUT_MS = 10_000
const MAX_FAILOVER_ATTEMPTS = 3
const TOKEN_CACHE_TTL_MS = 30_000
/** 「同 IP 其他账号近期成功」的有效窗口：只认最近 2 分钟，避免旧成功长期兜底一个坏 IP。 */
const ACCOUNT_HEALTH_WINDOW_MS = 2 * 60_000
/** 同一账号连续出现多少次传输异常后，判定为代理/链路级故障（不再享受单账号豁免）。 */
const MAX_ACCOUNT_TRANSIENT_FAILURES = 3
/** 明确属于代理/链路层的错误码：这些错误必须冷却 IP，不能拿其他账号的成功兜底。 */
const PROXY_LEVEL_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
])

type RaccoonFetchHandler = (
  input: FetchInput,
  init: RequestInit | undefined,
  baseFetch: typeof fetch,
) => Promise<Response>

/**
 * 进程级 Raccoon fetch 钩子栈：支持多个宿主实例并发创建与任意顺序卸载，
 * 避免多实例或热重载时直接覆盖 globalThis.fetch 导致恢复错乱。
 */
const raccoonFetchHandlers: RaccoonFetchHandler[] = []
let savedOriginalFetch: typeof fetch | null = null
let installedDispatcherFetch: typeof fetch | null = null

function registerRaccoonFetchHandler(handler: RaccoonFetchHandler): () => void {
  if (raccoonFetchHandlers.length === 0) {
    savedOriginalFetch = globalThis.fetch
    const base = savedOriginalFetch
    const dispatcher: typeof fetch = (input: FetchInput, init?: RequestInit) => {
      const current = raccoonFetchHandlers[raccoonFetchHandlers.length - 1]
      if (!current || !isRaccoonUrl(input)) {
        return base(input, init)
      }
      return current(input, init, base)
    }
    installedDispatcherFetch = dispatcher
    globalThis.fetch = dispatcher
  }
  raccoonFetchHandlers.push(handler)

  let removed = false
  return () => {
    if (removed) return
    removed = true
    const idx = raccoonFetchHandlers.lastIndexOf(handler)
    if (idx !== -1) raccoonFetchHandlers.splice(idx, 1)
    if (raccoonFetchHandlers.length === 0 && savedOriginalFetch !== null) {
      if (globalThis.fetch === installedDispatcherFetch) {
        globalThis.fetch = savedOriginalFetch
      }
      savedOriginalFetch = null
      installedDispatcherFetch = null
    }
  }
}

/** 判断目标请求是否发往 Raccoon (商汤) 域名。 */
export function isRaccoonUrl(input: FetchInput): boolean {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (!raw) return false
    const parsed = new URL(raw)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return host === "xiaohuanxiong.com" || host.endsWith(".xiaohuanxiong.com")
  } catch {
    return false
  }
}

function defaultConfig(): RaccoonProxyPoolConfig {
  return {
    enabled: false,
    strategy: "account-balanced",
    fallbackDirect: true,
    rebalanceOnFailure: true,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    proxies: [],
    accountBindings: {},
  }
}

function defaultHealth(): RaccoonProxyHealth {
  return {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    successCount: 0,
    failureCount: 0,
    lastLatencyMs: null,
    lastCheckedAt: null,
    lastError: null,
    lastSuccessAt: 0,
    accountStates: {},
  }
}

function normalizeStrategy(value: unknown): ProxyStrategy {
  if (value === "random") return "random"
  if (value === "round-robin") return "round-robin"
  return "account-balanced"
}

function normalizeCooldownMs(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(num)) return DEFAULT_COOLDOWN_MS
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(num)))
}

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true
  if (error instanceof Error && error.name === "AbortError") return true
  return false
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 判断一个传输层异常是否明确来自代理/链路，而不是某个账号的上游偶发抖动。 */
function isProxyLevelError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === "string" && PROXY_LEVEL_ERROR_CODES.has(code)) return true
  return /代理连接超时|等待代理响应头超时|TLS 握手超时|SOCKS5|HTTP 代理 CONNECT|代理认证失败/.test(errorMessage(error))
}

function proxyLabelOf(entry: RaccoonProxyEntry): string {
  const masked = maskProxyUrl(entry.url)
  return entry.name ? `${entry.name} (${masked})` : masked
}

export interface RaccoonProxyPoolOptions {
  home: string
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
  probeUrl?: string
  now?: () => number
  /** Raccoon 余额端点 HTTP 级缓存时长（默认 10 分钟，跟随 CODEARTS2API_CREDITS_CACHE_TTL_MS）。 */
  balanceThrottleTtlMs?: number
  resolveCredential?: (ref: string) => Promise<string | undefined>
  onRaccoonHttp502?: (info: { accessToken: string; url: string }) => Promise<unknown> | unknown
  /** 代理转发成功（2xx/3xx/4xx，非 5xx）时回调，用于清空账号的连续 502 计数。 */
  onRaccoonSuccess?: (info: { accountId?: string; url: string }) => void
  transport?: (
    input: FetchInput,
    init: RequestInit | undefined,
    proxy: ParsedProxyUrl,
    options?: ProxyTransportOptions,
  ) => Promise<Response>
}

export interface RaccoonProxyPoolService {
  load(): Promise<void>
  getStatus(): RaccoonProxyPoolStatus
  getStatusAsync(): Promise<RaccoonProxyPoolStatus>
  updateSettings(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
    rebalanceOnFailure?: boolean
    cooldownMs?: number
  }): Promise<RaccoonProxyPoolStatus>
  addProxy(input: { url: string; name?: string; enabled?: boolean }): Promise<{
    entry: RaccoonProxyView
    status: RaccoonProxyPoolStatus
  }>
  importProxies(text: string): Promise<{
    added: number
    skipped: number
    errors: string[]
    status: RaccoonProxyPoolStatus
  }>
  updateProxy(id: string, patch: { url?: string; name?: string; enabled?: boolean }): Promise<RaccoonProxyPoolStatus>
  deleteProxy(id: string): Promise<RaccoonProxyPoolStatus>
  setAccountBinding(accountId: string, proxyIds: string[]): Promise<RaccoonProxyPoolStatus>
  resetHealth(id?: string): RaccoonProxyPoolStatus
  testProxy(id: string): Promise<{
    id: string
    ok: boolean
    status?: number
    latencyMs: number
    error?: string
  }>
  testAllProxies(): Promise<
    Array<{
      id: string
      ok: boolean
      status?: number
      latencyMs: number
      error?: string
    }>
  >
  fetchWithPool(
    input: FetchInput,
    init: RequestInit | undefined,
    baseFetch: typeof fetch,
    accountIdHint?: string,
  ): Promise<Response>
  runWithBalanceBypass<T>(fn: () => Promise<T>): Promise<T>
  installGlobalFetchHook(): () => void
}

export function createRaccoonProxyPoolService(options: RaccoonProxyPoolOptions): RaccoonProxyPoolService {
  const file = join(options.home, FILE_NAME)
  const stateFile = join(options.home, "jet-hub", "state.json")
  const probeUrl = options.probeUrl ?? DEFAULT_PROBE_URL
  const now = options.now ?? (() => Date.now())
  const transport = options.transport ?? fetchViaProxy
  const balanceThrottle = createRaccoonBalanceThrottle({ ttlMs: options.balanceThrottleTtlMs, now })

  let config: RaccoonProxyPoolConfig = defaultConfig()
  const healthMap = new Map<string, RaccoonProxyHealth>()
  let cachedAccounts: RaccoonAccountRecord[] = []
  let tokenMapAt = 0
  let tokenToAccountId = new Map<string, string>()
  let rrCursor = 0
  let writeChain = Promise.resolve()

  function healthOf(id: string): RaccoonProxyHealth {
    let h = healthMap.get(id)
    if (!h) {
      h = defaultHealth()
      healthMap.set(id, h)
    }
    return h
  }

  function isProxyHealthy(entry: RaccoonProxyEntry, ts: number): boolean {
    return entry.enabled && healthOf(entry.id).cooldownUntil <= ts
  }

  async function refreshAccountsFromDisk(): Promise<RaccoonAccountRecord[]> {
    const state = await readJson(stateFile)
    const raw = state?.accounts
    const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : []
    cachedAccounts = list
      .filter((a) => a && a.provider === "raccoon" && typeof a.id === "string")
      .map((a) => ({
        id: String(a.id),
        nickname: typeof a.nickname === "string" && a.nickname.trim() ? a.nickname.trim() : String(a.id),
        enabled: a.enabled !== false,
        ...(typeof a.credentialRef === "string" ? { credentialRef: a.credentialRef } : {}),
      }))
    return cachedAccounts
  }

  async function resolveAccountIdByToken(accessToken: string): Promise<string | undefined> {
    if (!accessToken || !options.resolveCredential) return undefined
    const ts = now()
    if (ts - tokenMapAt < TOKEN_CACHE_TTL_MS && tokenToAccountId.has(accessToken)) {
      return tokenToAccountId.get(accessToken)
    }
    const accounts = await refreshAccountsFromDisk()
    const nextMap = new Map<string, string>()
    for (const acc of accounts) {
      if (!acc.credentialRef) continue
      try {
        const raw = await options.resolveCredential(acc.credentialRef)
        if (!raw) continue
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.access_token === "string" && parsed.access_token) {
          nextMap.set(parsed.access_token, acc.id)
        }
      } catch {
        continue
      }
    }
    tokenToAccountId = nextMap
    tokenMapAt = ts
    return nextMap.get(accessToken)
  }

  function sanitizeBindings(
    rawBindings: Record<string, string[]>,
    validProxyIds: Set<string>,
  ): Record<string, string[]> {
    const out: Record<string, string[]> = {}
    for (const [accountId, ids] of Object.entries(rawBindings)) {
      if (!accountId || !Array.isArray(ids)) continue
      const unique = [...new Set(ids.filter((id) => typeof id === "string" && validProxyIds.has(id)))]
      if (unique.length > 0) out[accountId] = unique
    }
    return out
  }

  /**
   * 计算每个 Raccoon 账号当前的有效代理分配与每个代理的挂载账号列表。
   * 规则：
   * 1. 先处理单独绑定 IP 的账号：优先在绑定 IP 中选负载最轻的健康代理；若全部不可用，
   *    当 rebalanceOnFailure=true 时自动均衡到池内其他负载最轻的健康代理。
   * 2. 再处理未单独绑定的账号：在所有健康代理中按当前账号数最少（负载最轻）稳定分配，
   *    实现每个 IP 自动均衡账号。
   */
  function computeAssignments(ts: number): {
    accountViews: RaccoonAccountBindingView[]
    byAccountId: Map<
      string,
      { primary: RaccoonProxyEntry | null; candidates: RaccoonProxyEntry[]; mode: AccountAssignmentMode }
    >
    assignedByProxy: Map<string, AssignedAccountRef[]>
  } {
    const proxyById = new Map(config.proxies.map((p) => [p.id, p]))
    const healthyProxies = config.proxies.filter((p) => isProxyHealthy(p, ts))
    const enabledProxies = config.proxies.filter((p) => p.enabled)
    const loadCount = new Map<string, number>(config.proxies.map((p) => [p.id, 0]))
    const assignedByProxy = new Map<string, AssignedAccountRef[]>(config.proxies.map((p) => [p.id, []]))
    const byAccountId = new Map<
      string,
      { primary: RaccoonProxyEntry | null; candidates: RaccoonProxyEntry[]; mode: AccountAssignmentMode }
    >()

    const pickLightest = (pool: RaccoonProxyEntry[]): RaccoonProxyEntry | null => {
      if (pool.length === 0) return null
      let best = pool[0]
      let bestLoad = loadCount.get(best.id) ?? 0
      for (let i = 1; i < pool.length; i += 1) {
        const cand = pool[i]
        const candLoad = loadCount.get(cand.id) ?? 0
        if (candLoad < bestLoad) {
          best = cand
          bestLoad = candLoad
        }
      }
      return best
    }

    const sortByLoadAsc = (pool: RaccoonProxyEntry[]): RaccoonProxyEntry[] =>
      pool.slice().sort((a, b) => (loadCount.get(a.id) ?? 0) - (loadCount.get(b.id) ?? 0))

    // 合并已知账号（state.json 中的账号 + 已有绑定记录但暂未在列表里的账号）
    const knownMap = new Map<string, RaccoonAccountRecord>()
    for (const acc of cachedAccounts) knownMap.set(acc.id, acc)
    for (const boundAccId of Object.keys(config.accountBindings)) {
      if (!knownMap.has(boundAccId)) {
        knownMap.set(boundAccId, { id: boundAccId, nickname: boundAccId, enabled: true })
      }
    }
    const allAccounts = [...knownMap.values()]

    const boundAccounts: RaccoonAccountRecord[] = []
    const autoAccounts: RaccoonAccountRecord[] = []
    for (const acc of allAccounts) {
      const boundIds = (config.accountBindings[acc.id] ?? []).filter((id) => proxyById.has(id))
      if (boundIds.length > 0) boundAccounts.push(acc)
      else autoAccounts.push(acc)
    }

    const viewMap = new Map<string, RaccoonAccountBindingView>()

    // 第一阶段：处理单独绑定了 IP 的账号
    for (const acc of boundAccounts) {
      const boundIds = (config.accountBindings[acc.id] ?? []).filter((id) => proxyById.has(id))
      const boundEntries = boundIds.map((id) => proxyById.get(id)!).filter(Boolean)
      const healthyBound = boundEntries.filter((p) => isProxyHealthy(p, ts))

      if (healthyBound.length > 0) {
        const primary = pickLightest(healthyBound)!
        const othersHealthy = config.rebalanceOnFailure
          ? sortByLoadAsc(healthyProxies.filter((p) => !boundIds.includes(p.id)))
          : []
        const candidates = [primary, ...healthyBound.filter((p) => p.id !== primary.id), ...othersHealthy]
        if (acc.enabled) {
          loadCount.set(primary.id, (loadCount.get(primary.id) ?? 0) + 1)
          assignedByProxy.get(primary.id)?.push({
            accountId: acc.id,
            nickname: acc.nickname,
            bound: true,
            rebalanced: false,
          })
        }
        byAccountId.set(acc.id, { primary, candidates, mode: "bound" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: primary.id,
          effectiveProxyLabel: proxyLabelOf(primary),
          mode: "bound",
        })
        continue
      }

      // 绑定 IP 全部不可用
      if (config.rebalanceOnFailure && healthyProxies.length > 0) {
        const fallback = pickLightest(healthyProxies)!
        const candidates = [fallback, ...sortByLoadAsc(healthyProxies.filter((p) => p.id !== fallback.id))]
        if (acc.enabled) {
          loadCount.set(fallback.id, (loadCount.get(fallback.id) ?? 0) + 1)
          assignedByProxy.get(fallback.id)?.push({
            accountId: acc.id,
            nickname: acc.nickname,
            bound: true,
            rebalanced: true,
          })
        }
        byAccountId.set(acc.id, { primary: fallback, candidates, mode: "rebalanced" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: fallback.id,
          effectiveProxyLabel: proxyLabelOf(fallback),
          mode: "rebalanced",
        })
      } else {
        const mode: AccountAssignmentMode = config.fallbackDirect ? "direct" : "unavailable"
        byAccountId.set(acc.id, { primary: null, candidates: [], mode })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: null,
          effectiveProxyLabel: config.fallbackDirect ? "回退直连" : "无可用绑定代理",
          mode,
        })
      }
    }

    // 第二阶段：处理未单独绑定的账号（按每 IP 账号数自动均衡）
    for (const acc of autoAccounts) {
      if (!config.enabled || enabledProxies.length === 0) {
        byAccountId.set(acc.id, { primary: null, candidates: [], mode: "direct" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: [],
          effectiveProxyId: null,
          effectiveProxyLabel: "直连",
          mode: "direct",
        })
        continue
      }

      // 计算原本（忽略冷却时）应归属的稳定槽位，用于判断当前是否因故障被重新均衡
      const enabledCount = enabledProxies.length
      const autoIndex = autoAccounts.indexOf(acc)
      const homeProxy = enabledProxies[autoIndex % enabledCount]

      if (healthyProxies.length > 0) {
        const primary = pickLightest(healthyProxies)!
        const rebalanced = !isProxyHealthy(homeProxy, ts) && primary.id !== homeProxy.id
        const candidates = config.rebalanceOnFailure
          ? [primary, ...sortByLoadAsc(healthyProxies.filter((p) => p.id !== primary.id))]
          : isProxyHealthy(homeProxy, ts)
            ? [homeProxy]
            : []

        const effective = config.rebalanceOnFailure ? primary : isProxyHealthy(homeProxy, ts) ? homeProxy : null
        if (effective) {
          if (acc.enabled) {
            loadCount.set(effective.id, (loadCount.get(effective.id) ?? 0) + 1)
            assignedByProxy.get(effective.id)?.push({
              accountId: acc.id,
              nickname: acc.nickname,
              bound: false,
              rebalanced,
            })
          }
          const mode: AccountAssignmentMode = rebalanced ? "rebalanced" : "auto"
          byAccountId.set(acc.id, { primary: effective, candidates, mode })
          viewMap.set(acc.id, {
            accountId: acc.id,
            nickname: acc.nickname,
            enabled: acc.enabled,
            boundProxyIds: [],
            effectiveProxyId: effective.id,
            effectiveProxyLabel: proxyLabelOf(effective),
            mode,
          })
        } else {
          const mode: AccountAssignmentMode = config.fallbackDirect ? "direct" : "unavailable"
          byAccountId.set(acc.id, { primary: null, candidates: [], mode })
          viewMap.set(acc.id, {
            accountId: acc.id,
            nickname: acc.nickname,
            enabled: acc.enabled,
            boundProxyIds: [],
            effectiveProxyId: null,
            effectiveProxyLabel: config.fallbackDirect ? "回退直连" : "原分配代理不可用",
            mode,
          })
        }
      } else {
        const mode: AccountAssignmentMode = config.fallbackDirect ? "direct" : "unavailable"
        byAccountId.set(acc.id, { primary: null, candidates: [], mode })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: [],
          effectiveProxyId: null,
          effectiveProxyLabel: config.fallbackDirect ? "回退直连" : "无健康代理",
          mode,
        })
      }
    }

    const accountViews = allAccounts.map((acc) => viewMap.get(acc.id)!)
    return { accountViews, byAccountId, assignedByProxy }
  }

  function toView(entry: RaccoonProxyEntry, assignedAccounts: AssignedAccountRef[] = []): RaccoonProxyView {
    const h = healthOf(entry.id)
    const cooldownLeftMs = Math.max(0, h.cooldownUntil - now())
    return {
      id: entry.id,
      url: maskProxyUrl(entry.url),
      name: entry.name,
      enabled: entry.enabled,
      createdAt: entry.createdAt,
      healthy: entry.enabled && cooldownLeftMs === 0,
      cooldownLeftMs,
      consecutiveFailures: h.consecutiveFailures,
      successCount: h.successCount,
      failureCount: h.failureCount,
      lastLatencyMs: h.lastLatencyMs,
      lastCheckedAt: h.lastCheckedAt,
      lastError: h.lastError,
      assignedAccounts,
    }
  }

  function getStatus(): RaccoonProxyPoolStatus {
    const ts = now()
    const { accountViews, assignedByProxy } = computeAssignments(ts)
    const views = config.proxies.map((entry) => toView(entry, assignedByProxy.get(entry.id) ?? []))
    const enabledCount = views.filter((p) => p.enabled).length
    const healthyCount = views.filter((p) => p.healthy).length
    return {
      enabled: config.enabled,
      strategy: config.strategy,
      fallbackDirect: config.fallbackDirect,
      rebalanceOnFailure: config.rebalanceOnFailure,
      cooldownMs: config.cooldownMs,
      summary: {
        total: views.length,
        enabled: enabledCount,
        healthy: healthyCount,
      },
      proxies: views,
      accounts: accountViews,
    }
  }

  async function getStatusAsync(): Promise<RaccoonProxyPoolStatus> {
    await refreshAccountsFromDisk()
    return getStatus()
  }

  async function save(): Promise<void> {
    const validIds = new Set(config.proxies.map((p) => p.id))
    config.accountBindings = sanitizeBindings(config.accountBindings, validIds)
    const snapshot: RaccoonProxyPoolConfig = {
      enabled: config.enabled,
      strategy: config.strategy,
      fallbackDirect: config.fallbackDirect,
      rebalanceOnFailure: config.rebalanceOnFailure,
      cooldownMs: config.cooldownMs,
      proxies: config.proxies.map((p) => ({ ...p })),
      accountBindings: { ...config.accountBindings },
    }
    writeChain = writeChain.then(() => writeJsonAtomic(file, snapshot))
    await writeChain
  }

  async function load(): Promise<void> {
    await refreshAccountsFromDisk()
    const raw = await readJson(file)
    if (!raw || typeof raw !== "object") {
      config = defaultConfig()
      return
    }
    const proxies: RaccoonProxyEntry[] = []
    if (Array.isArray(raw.proxies)) {
      for (const item of raw.proxies) {
        if (!item || typeof item !== "object" || typeof item.url !== "string") continue
        try {
          parseProxyUrl(item.url)
        } catch {
          continue
        }
        proxies.push({
          id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : randomUUID(),
          url: item.url.trim(),
          name: typeof item.name === "string" ? item.name.trim() : "",
          enabled: item.enabled !== false,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
        })
      }
    }
    const validIds = new Set(proxies.map((p) => p.id))
    const rawBindings =
      raw.accountBindings && typeof raw.accountBindings === "object" && !Array.isArray(raw.accountBindings)
        ? (raw.accountBindings as Record<string, string[]>)
        : {}
    config = {
      enabled: raw.enabled === true,
      strategy: normalizeStrategy(raw.strategy),
      fallbackDirect: raw.fallbackDirect !== false,
      rebalanceOnFailure: raw.rebalanceOnFailure !== false,
      cooldownMs: normalizeCooldownMs(raw.cooldownMs),
      proxies,
      accountBindings: sanitizeBindings(rawBindings, validIds),
    }
  }

  async function updateSettings(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
    rebalanceOnFailure?: boolean
    cooldownMs?: number
  }): Promise<RaccoonProxyPoolStatus> {
    if (typeof patch.enabled === "boolean") config.enabled = patch.enabled
    if (patch.strategy !== undefined) config.strategy = normalizeStrategy(patch.strategy)
    if (typeof patch.fallbackDirect === "boolean") config.fallbackDirect = patch.fallbackDirect
    if (typeof patch.rebalanceOnFailure === "boolean") config.rebalanceOnFailure = patch.rebalanceOnFailure
    if (patch.cooldownMs !== undefined) config.cooldownMs = normalizeCooldownMs(patch.cooldownMs)
    await save()
    return getStatusAsync()
  }

  async function addProxy(input: {
    url: string
    name?: string
    enabled?: boolean
  }): Promise<{ entry: RaccoonProxyView; status: RaccoonProxyPoolStatus }> {
    const parsed = parseProxyUrl(input.url)
    if (config.proxies.some((p) => p.url === parsed.raw)) {
      throw new Error("代理池中已存在相同的代理地址")
    }
    const entry: RaccoonProxyEntry = {
      id: randomUUID(),
      url: parsed.raw,
      name: typeof input.name === "string" ? input.name.trim() : "",
      enabled: input.enabled !== false,
      createdAt: new Date(now()).toISOString(),
    }
    config.proxies.push(entry)
    await save()
    const status = await getStatusAsync()
    const view = status.proxies.find((p) => p.id === entry.id) ?? toView(entry)
    return { entry: view, status }
  }

  async function importProxies(text: string): Promise<{
    added: number
    skipped: number
    errors: string[]
    status: RaccoonProxyPoolStatus
  }> {
    const lines = String(text ?? "").split(/\r?\n/)
    let added = 0
    let skipped = 0
    const errors: string[] = []
    const existing = new Set(config.proxies.map((p) => p.url))

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      let urlPart = trimmed
      let namePart = ""
      const hashIdx = trimmed.indexOf(" #")
      if (hashIdx > 0) {
        urlPart = trimmed.slice(0, hashIdx).trim()
        namePart = trimmed.slice(hashIdx + 2).trim()
      } else {
        const spaceIdx = trimmed.search(/\s+/)
        if (spaceIdx > 0) {
          urlPart = trimmed.slice(0, spaceIdx).trim()
          namePart = trimmed.slice(spaceIdx).trim()
        }
      }
      let parsed: ParsedProxyUrl
      try {
        parsed = parseProxyUrl(urlPart)
      } catch (err) {
        errors.push(`第 ${i + 1} 行：${errorMessage(err)}`)
        continue
      }
      if (existing.has(parsed.raw)) {
        skipped += 1
        continue
      }
      existing.add(parsed.raw)
      config.proxies.push({
        id: randomUUID(),
        url: parsed.raw,
        name: namePart,
        enabled: true,
        createdAt: new Date(now()).toISOString(),
      })
      added += 1
    }

    if (added > 0) await save()
    return { added, skipped, errors, status: await getStatusAsync() }
  }

  async function updateProxy(
    id: string,
    patch: { url?: string; name?: string; enabled?: boolean },
  ): Promise<RaccoonProxyPoolStatus> {
    const target = config.proxies.find((p) => p.id === id)
    if (!target) throw new Error("未找到指定代理")
    if (typeof patch.url === "string" && patch.url.trim() !== "") {
      const parsed = parseProxyUrl(patch.url)
      if (config.proxies.some((p) => p.id !== id && p.url === parsed.raw)) {
        throw new Error("代理池中已存在相同的代理地址")
      }
      if (target.url !== parsed.raw) {
        target.url = parsed.raw
        healthMap.set(id, defaultHealth())
      }
    }
    if (typeof patch.name === "string") target.name = patch.name.trim()
    if (typeof patch.enabled === "boolean") target.enabled = patch.enabled
    await save()
    return getStatusAsync()
  }

  async function deleteProxy(id: string): Promise<RaccoonProxyPoolStatus> {
    const index = config.proxies.findIndex((p) => p.id === id)
    if (index === -1) throw new Error("未找到指定代理")
    config.proxies.splice(index, 1)
    healthMap.delete(id)
    await save()
    return getStatusAsync()
  }

  async function setAccountBinding(accountId: string, proxyIds: string[]): Promise<RaccoonProxyPoolStatus> {
    const cleanAccountId = accountId.trim()
    if (!cleanAccountId) throw new Error("账号 ID 不能为空")
    const validIds = new Set(config.proxies.map((p) => p.id))
    const cleaned = [...new Set(proxyIds.filter((id) => typeof id === "string" && validIds.has(id)))]
    if (cleaned.length === 0) {
      delete config.accountBindings[cleanAccountId]
    } else {
      config.accountBindings[cleanAccountId] = cleaned
    }
    await save()
    return getStatusAsync()
  }

  function resetHealth(id?: string): RaccoonProxyPoolStatus {
    if (id) {
      healthMap.set(id, defaultHealth())
    } else {
      healthMap.clear()
    }
    return getStatus()
  }

  function hasOtherHealthyAccount(h: RaccoonProxyHealth, excludeAccountId: string | undefined, ts: number): boolean {
    for (const [accId, state] of Object.entries(h.accountStates)) {
      if (excludeAccountId && accId === excludeAccountId) continue
      if (state.ok && ts - state.at < ACCOUNT_HEALTH_WINDOW_MS) {
        return true
      }
    }
    return false
  }

  function recordSuccess(id: string, latencyMs: number, accountId?: string) {
    const ts = now()
    const h = healthOf(id)
    h.consecutiveFailures = 0
    h.cooldownUntil = 0
    h.successCount += 1
    h.lastLatencyMs = latencyMs
    h.lastCheckedAt = new Date(ts).toISOString()
    h.lastError = null
    h.lastSuccessAt = ts
    if (accountId) {
      h.accountStates[accountId] = { ok: true, at: ts, failures: 0 }
    }
  }

  function recordFailure(
    id: string,
    message: string,
    opts: { latencyMs?: number; accountId?: string; forceCooldown?: boolean } = {},
  ): boolean {
    const ts = now()
    const h = healthOf(id)
    h.failureCount += 1
    if (opts.latencyMs !== undefined) h.lastLatencyMs = opts.latencyMs
    h.lastCheckedAt = new Date(ts).toISOString()
    h.lastError = message
    let accountFailures = 0
    if (opts.accountId) {
      accountFailures = (h.accountStates[opts.accountId]?.failures ?? 0) + 1
      h.accountStates[opts.accountId] = { ok: false, at: ts, failures: accountFailures }
    }
    // 只有「能明确归因到某个账号」的**偶发**失败，才允许因同 IP 其他账号近期正常而豁免冷却：
    // - accountId 为空 = 无法归因的通用代理失败，不兜底；
    // - 代理/链路级错误由调用方以 forceCooldown 传入，不兜底；
    // - 同一账号连续异常达到阈值后不再豁免 —— 否则一个坏 IP 会被另一个健康账号无限期掩盖。
    if (
      !opts.forceCooldown &&
      opts.accountId &&
      accountFailures < MAX_ACCOUNT_TRANSIENT_FAILURES &&
      hasOtherHealthyAccount(h, opts.accountId, ts)
    ) {
      h.consecutiveFailures = 0
      h.cooldownUntil = 0
      return false
    }
    h.consecutiveFailures += 1
    h.cooldownUntil = ts + config.cooldownMs
    return true
  }

  async function testProxy(id: string) {
    const entry = config.proxies.find((p) => p.id === id)
    if (!entry) throw new Error("未找到指定代理")
    const parsed = parseProxyUrl(entry.url)
    const startedAt = now()
    try {
      const response = await transport(
        probeUrl,
        { method: "HEAD", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
        parsed,
        {
          connectTimeoutMs: PROBE_TIMEOUT_MS,
          responseHeaderTimeoutMs: PROBE_TIMEOUT_MS,
          readIdleTimeoutMs: PROBE_TIMEOUT_MS,
        },
      )
      await response.body?.cancel().catch(() => {})
      const latencyMs = Math.max(0, now() - startedAt)
      if (response.status === 407 || response.status >= 500) {
        const msg =
          response.status === 407 ? "代理认证失败（HTTP 407）" : `代理探测返回异常状态（HTTP ${response.status}）`
        recordFailure(id, msg, { latencyMs, forceCooldown: true })
        return { id, ok: false, status: response.status, latencyMs, error: msg }
      }
      recordSuccess(id, latencyMs)
      return { id, ok: true, status: response.status, latencyMs }
    } catch (error) {
      const latencyMs = Math.max(0, now() - startedAt)
      const msg = errorMessage(error)
      recordFailure(id, msg, { latencyMs, forceCooldown: true })
      return { id, ok: false, latencyMs, error: msg }
    }
  }

  async function testAllProxies() {
    const targets = config.proxies.filter((p) => p.enabled)
    const results: Array<{ id: string; ok: boolean; status?: number; latencyMs: number; error?: string }> = []
    const concurrency = 4
    let cursor = 0
    async function worker() {
      while (cursor < targets.length) {
        const index = cursor++
        results[index] = await testProxy(targets[index].id)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
    return results
  }

  function pickGenericCandidates(): RaccoonProxyEntry[] {
    const enabled = config.proxies.filter((p) => p.enabled)
    if (enabled.length === 0) return []
    const ts = now()
    const ready = enabled.filter((p) => healthOf(p.id).cooldownUntil <= ts)
    const pool =
      ready.length > 0
        ? ready
        : enabled.slice().sort((a, b) => healthOf(a.id).cooldownUntil - healthOf(b.id).cooldownUntil)

    if (config.strategy === "random") {
      const shuffled = pool.slice()
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1))
        const tmp = shuffled[i]
        shuffled[i] = shuffled[j]
        shuffled[j] = tmp
      }
      return shuffled
    }

    const start = rrCursor % pool.length
    rrCursor = (rrCursor + 1) % 1_000_000
    return pool.slice(start).concat(pool.slice(0, start))
  }

  function pickCandidatesForAccount(accountId: string | undefined): {
    candidates: RaccoonProxyEntry[]
    strictBoundUnavailable: boolean
  } {
    if (!accountId) {
      return { candidates: pickGenericCandidates(), strictBoundUnavailable: false }
    }
    const hasExplicitBinding = (config.accountBindings[accountId]?.length ?? 0) > 0
    if (!hasExplicitBinding && config.strategy !== "account-balanced") {
      return { candidates: pickGenericCandidates(), strictBoundUnavailable: false }
    }

    const { byAccountId } = computeAssignments(now())
    const assigned = byAccountId.get(accountId)
    if (!assigned) {
      return { candidates: pickGenericCandidates(), strictBoundUnavailable: false }
    }
    if (assigned.candidates.length === 0) {
      return { candidates: [], strictBoundUnavailable: assigned.mode === "unavailable" }
    }
    return { candidates: assigned.candidates, strictBoundUnavailable: false }
  }

  async function fetchWithPool(
    input: FetchInput,
    init: RequestInit | undefined,
    baseFetch: typeof fetch,
    accountIdHint?: string,
  ): Promise<Response> {
    if (!config.enabled) return baseFetch(input, init)

    let accountId = accountIdHint
    if (!accountId) {
      const token = extractBearerToken(input, init)
      if (token) {
        accountId = await resolveAccountIdByToken(token)
      }
    }

    const { candidates, strictBoundUnavailable } = pickCandidatesForAccount(accountId)
    if (candidates.length === 0) {
      if (strictBoundUnavailable && !config.fallbackDirect) {
        throw new Error(`账号 ${accountId} 绑定的代理 IP 当前均不可用，且未开启自动均衡或回退直连`)
      }
      if (config.fallbackDirect || !strictBoundUnavailable) {
        return baseFetch(input, init)
      }
      throw new Error("Raccoon 代理池无可用代理")
    }

    const maxAttempts = config.rebalanceOnFailure
      ? Math.min(candidates.length, MAX_FAILOVER_ATTEMPTS)
      : candidates.length
    let lastError: unknown
    for (let i = 0; i < maxAttempts; i += 1) {
      const entry = candidates[i]
      let parsed: ParsedProxyUrl
      try {
        parsed = parseProxyUrl(entry.url)
      } catch (err) {
        recordFailure(entry.id, errorMessage(err), { accountId, forceCooldown: true })
        lastError = err
        continue
      }
      const startedAt = now()
      try {
        const response = await transport(input, init, parsed)
        const latencyMs = Math.max(0, now() - startedAt)
        if (response.status === 407) {
          await response.body?.cancel().catch(() => {})
          recordFailure(entry.id, "代理认证失败（HTTP 407）", { latencyMs, accountId, forceCooldown: true })
          lastError = new Error("代理认证失败（HTTP 407）")
          continue
        }
        // 收到上游 HTTP 响应说明代理链路已通：
        // - 2xx/3xx/4xx（含 429 账号限流）：记为代理成功（仅 2xx/3xx/非 429 计入该账号正常状态）；
        // - 5xx（如 502 账号失效）：属于账号或上游服务端异常，绝不因此将代理 IP 判死冷却。
        if (response.status < 500) {
          const accountHealthy = response.status !== 429 && response.status !== 401 && response.status !== 403
          recordSuccess(entry.id, latencyMs, accountHealthy ? accountId : undefined)
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          options.onRaccoonSuccess?.({ accountId, url })
        }
        return response
      } catch (error) {
        if (isAbortError(error, init?.signal)) throw error
        const msg = errorMessage(error)
        const cooled = recordFailure(entry.id, msg, {
          latencyMs: Math.max(0, now() - startedAt),
          accountId,
          // 传输层/代理链路错误即使带有 accountId 也不能归因到账号，必须冷却 IP；
          // 只有普通的上游连接抖动才允许走「同 IP 其他账号近期正常」的偶发豁免。
          forceCooldown: isProxyLevelError(error),
        })
        if (cooled) {
          options.logger?.warn?.(
            `[raccoon-proxy] 代理 ${maskProxyUrl(entry.url)} 请求失败，已冷却 ${Math.round(config.cooldownMs / 1000)}s：${msg}`,
          )
        } else {
          options.logger?.warn?.(
            `[raccoon-proxy] 代理 ${maskProxyUrl(entry.url)} 单账号请求异常（该 IP 下仍有其他正常账号，保持健康）：${msg}`,
          )
        }
        lastError = error
      }
    }

    if (config.fallbackDirect) {
      options.logger?.warn?.("[raccoon-proxy] 代理池均不可用，已回退直连")
      return baseFetch(input, init)
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "Raccoon 代理池无可用代理"))
  }

  function installGlobalFetchHook(): () => void {
    const handler: RaccoonFetchHandler = (input, init, baseFetch) => {
      const doFetch = () => (config.enabled ? fetchWithPool(input, init, baseFetch) : baseFetch(input, init))
      const pending = balanceThrottle.handle(input, init, doFetch)
      if (!options.onRaccoonHttp502) return pending
      const token = extractBearerToken(input, init)
      if (!token) return pending
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      return pending.then((response) => {
        if (response.status === 502) {
          void Promise.resolve(options.onRaccoonHttp502?.({ accessToken: token, url })).catch(() => {})
        }
        return response
      })
    }
    return registerRaccoonFetchHandler(handler)
  }

  return {
    load,
    getStatus,
    getStatusAsync,
    updateSettings,
    addProxy,
    importProxies,
    updateProxy,
    deleteProxy,
    setAccountBinding,
    resetHealth,
    testProxy,
    testAllProxies,
    fetchWithPool,
    runWithBalanceBypass: balanceThrottle.runWithBypass,
    installGlobalFetchHook,
  }
}
