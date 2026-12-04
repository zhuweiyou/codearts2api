/**
 * Raccoon (商汤) 代理池服务：
 * - 管理多代理配置、持久化（<home>/raccoon-proxy-pool.json，权限 0600）；
 * - 按轮询 / 随机策略调度代理，支持失败自动冷却与故障切换（failover）；
 * - 仅拦截发往 xiaohuanxiong.com 的请求，不影响任何其他渠道。
 */

import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"
import { extractBearerToken } from "../auto-disable/auto-disable-502.service.ts"
import { fetchViaProxy, maskProxyUrl, parseProxyUrl, type FetchInput, type ParsedProxyUrl } from "./proxy-transport.ts"

export type ProxyStrategy = "round-robin" | "random"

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
  cooldownMs: number
  proxies: RaccoonProxyEntry[]
}

export interface RaccoonProxyHealth {
  consecutiveFailures: number
  cooldownUntil: number
  successCount: number
  failureCount: number
  lastLatencyMs: number | null
  lastCheckedAt: string | null
  lastError: string | null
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
}

export interface RaccoonProxyPoolStatus {
  enabled: boolean
  strategy: ProxyStrategy
  fallbackDirect: boolean
  cooldownMs: number
  summary: {
    total: number
    enabled: number
    healthy: number
  }
  proxies: RaccoonProxyView[]
}

const FILE_NAME = "raccoon-proxy-pool.json"
const DEFAULT_COOLDOWN_MS = 60_000
const MIN_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_MS = 3_600_000
const DEFAULT_PROBE_URL = "https://xiaohuanxiong.com/"
const PROBE_TIMEOUT_MS = 10_000
const MAX_FAILOVER_ATTEMPTS = 3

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
    strategy: "round-robin",
    fallbackDirect: true,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    proxies: [],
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
  }
}

function normalizeStrategy(value: unknown): ProxyStrategy {
  return value === "random" ? "random" : "round-robin"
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

export interface RaccoonProxyPoolOptions {
  home: string
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
  probeUrl?: string
  now?: () => number
  onRaccoonHttp502?: (info: { accessToken: string; url: string }) => Promise<unknown> | unknown
  transport?: (
    input: FetchInput,
    init: RequestInit | undefined,
    proxy: ParsedProxyUrl,
    options?: { connectTimeoutMs?: number },
  ) => Promise<Response>
}

export interface RaccoonProxyPoolService {
  load(): Promise<void>
  getStatus(): RaccoonProxyPoolStatus
  updateSettings(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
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
  fetchWithPool(input: FetchInput, init: RequestInit | undefined, baseFetch: typeof fetch): Promise<Response>
  installGlobalFetchHook(): () => void
}

export function createRaccoonProxyPoolService(options: RaccoonProxyPoolOptions): RaccoonProxyPoolService {
  const file = join(options.home, FILE_NAME)
  const probeUrl = options.probeUrl ?? DEFAULT_PROBE_URL
  const now = options.now ?? (() => Date.now())
  const transport = options.transport ?? fetchViaProxy

  let config: RaccoonProxyPoolConfig = defaultConfig()
  const healthMap = new Map<string, RaccoonProxyHealth>()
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

  function toView(entry: RaccoonProxyEntry): RaccoonProxyView {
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
    }
  }

  function getStatus(): RaccoonProxyPoolStatus {
    const views = config.proxies.map(toView)
    const enabledCount = views.filter((p) => p.enabled).length
    const healthyCount = views.filter((p) => p.healthy).length
    return {
      enabled: config.enabled,
      strategy: config.strategy,
      fallbackDirect: config.fallbackDirect,
      cooldownMs: config.cooldownMs,
      summary: {
        total: views.length,
        enabled: enabledCount,
        healthy: healthyCount,
      },
      proxies: views,
    }
  }

  async function save(): Promise<void> {
    const snapshot: RaccoonProxyPoolConfig = {
      enabled: config.enabled,
      strategy: config.strategy,
      fallbackDirect: config.fallbackDirect,
      cooldownMs: config.cooldownMs,
      proxies: config.proxies.map((p) => ({ ...p })),
    }
    writeChain = writeChain.then(() => writeJsonAtomic(file, snapshot))
    await writeChain
  }

  async function load(): Promise<void> {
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
    config = {
      enabled: raw.enabled === true,
      strategy: normalizeStrategy(raw.strategy),
      fallbackDirect: raw.fallbackDirect !== false,
      cooldownMs: normalizeCooldownMs(raw.cooldownMs),
      proxies,
    }
  }

  async function updateSettings(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
    cooldownMs?: number
  }): Promise<RaccoonProxyPoolStatus> {
    if (typeof patch.enabled === "boolean") config.enabled = patch.enabled
    if (patch.strategy !== undefined) config.strategy = normalizeStrategy(patch.strategy)
    if (typeof patch.fallbackDirect === "boolean") config.fallbackDirect = patch.fallbackDirect
    if (patch.cooldownMs !== undefined) config.cooldownMs = normalizeCooldownMs(patch.cooldownMs)
    await save()
    return getStatus()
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
    return { entry: toView(entry), status: getStatus() }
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
    return { added, skipped, errors, status: getStatus() }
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
    return getStatus()
  }

  async function deleteProxy(id: string): Promise<RaccoonProxyPoolStatus> {
    const index = config.proxies.findIndex((p) => p.id === id)
    if (index === -1) throw new Error("未找到指定代理")
    config.proxies.splice(index, 1)
    healthMap.delete(id)
    await save()
    return getStatus()
  }

  function resetHealth(id?: string): RaccoonProxyPoolStatus {
    if (id) {
      healthMap.set(id, defaultHealth())
    } else {
      healthMap.clear()
    }
    return getStatus()
  }

  function recordSuccess(id: string, latencyMs: number) {
    const h = healthOf(id)
    h.consecutiveFailures = 0
    h.cooldownUntil = 0
    h.successCount += 1
    h.lastLatencyMs = latencyMs
    h.lastCheckedAt = new Date(now()).toISOString()
    h.lastError = null
  }

  function recordFailure(id: string, message: string, latencyMs?: number) {
    const h = healthOf(id)
    h.consecutiveFailures += 1
    h.failureCount += 1
    h.cooldownUntil = now() + config.cooldownMs
    if (latencyMs !== undefined) h.lastLatencyMs = latencyMs
    h.lastCheckedAt = new Date(now()).toISOString()
    h.lastError = message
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
        { connectTimeoutMs: PROBE_TIMEOUT_MS },
      )
      await response.body?.cancel().catch(() => {})
      const latencyMs = Math.max(0, now() - startedAt)
      recordSuccess(id, latencyMs)
      return { id, ok: true, status: response.status, latencyMs }
    } catch (error) {
      const latencyMs = Math.max(0, now() - startedAt)
      const msg = errorMessage(error)
      recordFailure(id, msg, latencyMs)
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

  function pickCandidates(): RaccoonProxyEntry[] {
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

  async function fetchWithPool(
    input: FetchInput,
    init: RequestInit | undefined,
    baseFetch: typeof fetch,
  ): Promise<Response> {
    if (!config.enabled) return baseFetch(input, init)
    const candidates = pickCandidates()
    if (candidates.length === 0) return baseFetch(input, init)

    const attempts = Math.min(candidates.length, MAX_FAILOVER_ATTEMPTS)
    let lastError: unknown
    for (let i = 0; i < attempts; i += 1) {
      const entry = candidates[i]
      let parsed: ParsedProxyUrl
      try {
        parsed = parseProxyUrl(entry.url)
      } catch (err) {
        recordFailure(entry.id, errorMessage(err))
        lastError = err
        continue
      }
      const startedAt = now()
      try {
        const response = await transport(input, init, parsed)
        recordSuccess(entry.id, Math.max(0, now() - startedAt))
        return response
      } catch (error) {
        if (isAbortError(error, init?.signal)) throw error
        const msg = errorMessage(error)
        recordFailure(entry.id, msg, Math.max(0, now() - startedAt))
        options.logger?.warn?.(
          `[raccoon-proxy] 代理 ${maskProxyUrl(entry.url)} 请求失败，已冷却 ${Math.round(config.cooldownMs / 1000)}s：${msg}`,
        )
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
    const originalFetch = globalThis.fetch
    const wrappedFetch: typeof fetch = (input: FetchInput, init?: RequestInit) => {
      if (!isRaccoonUrl(input)) {
        return originalFetch(input, init)
      }
      const pending = config.enabled ? fetchWithPool(input, init, originalFetch) : originalFetch(input, init)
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
    globalThis.fetch = wrappedFetch
    return () => {
      if (globalThis.fetch === wrappedFetch) {
        globalThis.fetch = originalFetch
      }
    }
  }

  return {
    load,
    getStatus,
    updateSettings,
    addProxy,
    importProxies,
    updateProxy,
    deleteProxy,
    resetHealth,
    testProxy,
    testAllProxies,
    fetchWithPool,
    installGlobalFetchHook,
  }
}
