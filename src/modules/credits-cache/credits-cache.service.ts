/**
 * 积分余额缓存与失败回退服务：
 * - 持久化保存到 <home>/credits-cache.json（重启不丢失上次成功积分）；
 * - 在 TTL 内（默认 10 分钟）复用缓存，避免频繁请求上游；
 * - 查询失败时自动回退上一次成功缓存的积分数量，并附带 staleError / cachedAt / fromStaleCache
 *   供前端在积分旁以括号标注「（积分查询失败）」及详细 tooltip。
 */

import { join } from "node:path"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"
import { isHttp502Error } from "../auto-disable/auto-disable-502.service.ts"

const CACHE_FILE = "credits-cache.json"
const CACHE_VERSION = 1
const DEFAULT_TTL_MS = 10 * 60 * 1000
const MIN_TTL_MS = 10 * 1000
const MAX_TTL_MS = 24 * 60 * 60 * 1000
/** 不需要远程查询的纯本地派生渠道（直接透传上游）。 */
const BYPASS_PROVIDERS = new Set(["opencode"])

export interface CachedAccountCredit {
  accountId: string
  nickname?: string
  balance: any
  extra?: any
  fetchedAt: number
  lastAttemptAt: number
  lastError?: string
}

export interface CachedProviderCredits {
  provider: string
  windowDays?: number | null
  imminentDays?: number | null
  locked?: any
  lastAttemptAt: number
  /** 最近一次完整（未带 accountIds 裁剪）查询的时间戳；子集查询不更新此字段。 */
  fullFetchedAt: number
  accounts: Record<string, CachedAccountCredit>
}

interface CreditsCacheDocument {
  version: number
  providers: Record<string, CachedProviderCredits>
}

export interface CreditsCacheOptions {
  home: string
  ttlMs?: number
  now?: () => number
  onHttp502Account?: (info: { provider: string; accountId: string; error: string }) => Promise<unknown> | unknown
  /** 上游账号查询成功时回调，用于清空该账号的连续 502 计数。 */
  onAccountSuccess?: (info: { provider: string; accountId: string }) => void
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
}

export interface CreditsCacheService {
  load(): Promise<void>
  query(
    payload: { provider?: string; force?: boolean; accountIds?: string[] },
    fetchUpstream: (payload: any) => Promise<any>,
  ): Promise<any>
  invalidateProvider(provider?: string, deletedAccountId?: string): void
  getTtlMs(): number
}

export function resolveCreditsCacheTtlMs(env = process.env): number {
  const raw = env.CODEARTS2API_CREDITS_CACHE_TTL_MS?.trim()
  if (!raw) return DEFAULT_TTL_MS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, parsed))
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  const text = String(error ?? "").trim()
  return text || "积分查询失败"
}

function buildRowFromCache(entry: CachedAccountCredit): any {
  const row: any = {
    accountId: entry.accountId,
    nickname: entry.nickname,
    balance: entry.balance,
    ...(entry.extra !== undefined ? { extra: entry.extra } : {}),
    cachedAt: entry.fetchedAt,
  }
  if (entry.lastError) {
    row.staleError = entry.lastError
    row.fromStaleCache = true
  }
  return row
}

export function createCreditsCacheService(options: CreditsCacheOptions): CreditsCacheService {
  const file = join(options.home, CACHE_FILE)
  const ttlMs = options.ttlMs ?? resolveCreditsCacheTtlMs()
  const now = options.now ?? (() => Date.now())

  let loaded = false
  let doc: CreditsCacheDocument = { version: CACHE_VERSION, providers: {} }
  let writeChain = Promise.resolve()
  const inflight = new Map<string, Promise<any>>()

  async function load(): Promise<void> {
    if (loaded) return
    loaded = true
    const raw = await readJson(file)
    if (!raw || typeof raw !== "object" || raw.version !== CACHE_VERSION || typeof raw.providers !== "object") {
      doc = { version: CACHE_VERSION, providers: {} }
      return
    }
    const providers: Record<string, CachedProviderCredits> = {}
    for (const [provider, entry] of Object.entries<any>(raw.providers)) {
      if (!entry || typeof entry !== "object" || typeof entry.accounts !== "object") continue
      const accounts: Record<string, CachedAccountCredit> = {}
      for (const [accountId, acc] of Object.entries<any>(entry.accounts)) {
        if (!acc || typeof acc !== "object" || acc.balance == null) continue
        accounts[accountId] = {
          accountId,
          ...(typeof acc.nickname === "string" ? { nickname: acc.nickname } : {}),
          balance: acc.balance,
          ...(acc.extra !== undefined ? { extra: acc.extra } : {}),
          fetchedAt: typeof acc.fetchedAt === "number" ? acc.fetchedAt : 0,
          lastAttemptAt: typeof acc.lastAttemptAt === "number" ? acc.lastAttemptAt : 0,
          ...(typeof acc.lastError === "string" && acc.lastError ? { lastError: acc.lastError } : {}),
        }
      }
      providers[provider] = {
        provider,
        ...(entry.windowDays !== undefined ? { windowDays: entry.windowDays } : {}),
        ...(entry.imminentDays !== undefined ? { imminentDays: entry.imminentDays } : {}),
        ...(entry.locked !== undefined ? { locked: entry.locked } : {}),
        lastAttemptAt: typeof entry.lastAttemptAt === "number" ? entry.lastAttemptAt : 0,
        fullFetchedAt:
          typeof entry.fullFetchedAt === "number"
            ? entry.fullFetchedAt
            : typeof entry.lastAttemptAt === "number"
              ? entry.lastAttemptAt
              : 0,
        accounts,
      }
    }
    doc = { version: CACHE_VERSION, providers }
  }

  async function save(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(doc))
    writeChain = writeChain
      .then(() => writeJsonAtomic(file, snapshot))
      .catch((err) => {
        options.logger?.warn?.(`[credits-cache] 写入缓存失败：${errorMessage(err)}`)
      })
    await writeChain
  }

  function canServeFromCache(provider: string, requestedIds: string[] | undefined): boolean {
    const entry = doc.providers[provider]
    if (!entry) return false
    const ts = now()
    if (requestedIds && requestedIds.length > 0) {
      return requestedIds.every((id) => {
        const acc = entry.accounts[id]
        return acc !== undefined && acc.balance != null && ts - acc.lastAttemptAt < ttlMs
      })
    }
    return entry.fullFetchedAt > 0 && ts - entry.fullFetchedAt < ttlMs && Object.keys(entry.accounts).length > 0
  }

  function buildResponseFromCache(provider: string, requestedIds: string[] | undefined): any {
    const entry = doc.providers[provider]
    const all = Object.values(entry.accounts)
    const filtered = requestedIds ? all.filter((acc) => requestedIds.includes(acc.accountId)) : all
    return {
      accounts: filtered.map(buildRowFromCache),
      ...(entry.windowDays !== undefined ? { windowDays: entry.windowDays } : {}),
      ...(entry.imminentDays !== undefined ? { imminentDays: entry.imminentDays } : {}),
      ...(entry.locked !== undefined ? { locked: entry.locked } : {}),
      fromCache: false,
      cachedAt: entry.lastAttemptAt,
    }
  }

  async function query(
    payload: { provider?: string; force?: boolean; accountIds?: string[] },
    fetchUpstream: (payload: any) => Promise<any>,
  ): Promise<any> {
    await load()
    const provider = typeof payload?.provider === "string" ? payload.provider.trim() : ""
    if (!provider || BYPASS_PROVIDERS.has(provider)) {
      return fetchUpstream(payload)
    }

    const force = payload?.force === true
    const requestedIds = Array.isArray(payload?.accountIds)
      ? payload.accountIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined

    if (!force && canServeFromCache(provider, requestedIds)) {
      return buildResponseFromCache(provider, requestedIds)
    }

    const inflightKey = `${provider}|${requestedIds ? requestedIds.slice().sort().join(",") : "*"}`
    const existing = inflight.get(inflightKey)
    if (existing) return existing

    const task = (async () => {
      const ts = now()
      let providerEntry = doc.providers[provider]
      if (!providerEntry) {
        providerEntry = { provider, lastAttemptAt: 0, fullFetchedAt: 0, accounts: {} }
        doc.providers[provider] = providerEntry
      }

      try {
        const upstream = await fetchUpstream(payload)
        if (!upstream || typeof upstream !== "object" || !Array.isArray(upstream.accounts)) {
          return upstream
        }

        const seenIds = new Set<string>()
        const http502Hits: Array<{ accountId: string; error: string }> = []
        const mergedAccounts = upstream.accounts.map((rawRow: any) => {
          const accountId = String(rawRow?.accountId ?? "")
          if (!accountId) return rawRow
          seenIds.add(accountId)

          const prev = providerEntry.accounts[accountId]
          const hasValidBalance = rawRow.balance !== null && rawRow.balance !== undefined && !rawRow.error
          if (hasValidBalance) {
            const updated: CachedAccountCredit = {
              accountId,
              ...(typeof rawRow.nickname === "string"
                ? { nickname: rawRow.nickname }
                : prev?.nickname
                  ? { nickname: prev.nickname }
                  : {}),
              balance: rawRow.balance,
              ...(rawRow.extra !== undefined ? { extra: rawRow.extra } : {}),
              fetchedAt: ts,
              lastAttemptAt: ts,
            }
            providerEntry.accounts[accountId] = updated
            options.onAccountSuccess?.({ provider, accountId })
            return {
              ...rawRow,
              cachedAt: ts,
            }
          }

          // 查询失败：若有上一次成功缓存的积分数量，回退显示上次缓存 + 标记 staleError
          const errText = typeof rawRow.error === "string" && rawRow.error.trim() ? rawRow.error.trim() : "积分查询失败"
          if (isHttp502Error(errText)) {
            http502Hits.push({ accountId, error: errText })
          }
          if (prev && prev.balance !== null && prev.balance !== undefined) {
            prev.lastAttemptAt = ts
            prev.lastError = errText
            if (typeof rawRow.nickname === "string" && rawRow.nickname) prev.nickname = rawRow.nickname
            const fallbackRow: any = {
              ...rawRow,
              balance: prev.balance,
              ...(rawRow.extra !== undefined
                ? { extra: rawRow.extra }
                : prev.extra !== undefined
                  ? { extra: prev.extra }
                  : {}),
              staleError: errText,
              cachedAt: prev.fetchedAt,
              fromStaleCache: true,
            }
            delete fallbackRow.error
            return fallbackRow
          }

          return rawRow
        })

        if (http502Hits.length > 0 && options.onHttp502Account) {
          for (const hit of http502Hits) {
            try {
              await options.onHttp502Account({ provider, accountId: hit.accountId, error: hit.error })
            } catch {
              /* 禁用失败不影响积分缓存回退返回 */
            }
          }
        }

        // 全量查询时同步清理已删除账号的缓存记录，并更新 fullFetchedAt
        if (!requestedIds) {
          for (const cachedId of Object.keys(providerEntry.accounts)) {
            if (!seenIds.has(cachedId)) delete providerEntry.accounts[cachedId]
          }
          providerEntry.fullFetchedAt = ts
        }

        providerEntry.lastAttemptAt = ts
        if (upstream.windowDays !== undefined) providerEntry.windowDays = upstream.windowDays
        if (upstream.imminentDays !== undefined) providerEntry.imminentDays = upstream.imminentDays
        if (upstream.locked !== undefined) providerEntry.locked = upstream.locked
        await save()

        return {
          ...upstream,
          accounts: mergedAccounts,
          // 阻止上游前端看到 fromCache: true 后 2.5 秒再次强刷
          fromCache: false,
          cachedAt: ts,
        }
      } catch (error) {
        const errText = errorMessage(error)
        const cachedList = Object.values(providerEntry.accounts)
        const matched = requestedIds ? cachedList.filter((acc) => requestedIds.includes(acc.accountId)) : cachedList
        if (matched.length > 0) {
          for (const acc of matched) {
            acc.lastAttemptAt = ts
            acc.lastError = errText
          }
          providerEntry.lastAttemptAt = ts
          await save()
          return {
            accounts: matched.map(buildRowFromCache),
            ...(providerEntry.windowDays !== undefined ? { windowDays: providerEntry.windowDays } : {}),
            ...(providerEntry.imminentDays !== undefined ? { imminentDays: providerEntry.imminentDays } : {}),
            ...(providerEntry.locked !== undefined ? { locked: providerEntry.locked } : {}),
            fromCache: false,
            cachedAt: ts,
          }
        }
        throw error
      }
    })().finally(() => {
      if (inflight.get(inflightKey) === task) inflight.delete(inflightKey)
    })

    inflight.set(inflightKey, task)
    return task
  }

  function invalidateProvider(provider?: string, deletedAccountId?: string): void {
    if (provider) {
      const entry = doc.providers[provider]
      if (!entry) return
      entry.lastAttemptAt = 0
      entry.fullFetchedAt = 0
      if (deletedAccountId) delete entry.accounts[deletedAccountId]
      void save()
      return
    }
    for (const entry of Object.values(doc.providers)) {
      entry.lastAttemptAt = 0
      entry.fullFetchedAt = 0
    }
    void save()
  }

  return {
    load,
    query,
    invalidateProvider,
    getTtlMs: () => ttlMs,
  }
}
