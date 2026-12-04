/**
 * 前端轻量状态：追踪各渠道账号顺序及「积分查询失败（回退显示上次缓存）」标记。
 * 由 hostRpcCall 在拦截 account.list 与 credits.balances 时写入，
 * 供渠道管理页的 CreditsStaleBadge 在对应账号卡片积分旁标注「（积分查询失败）」。
 */

export interface StaleCreditInfo {
  accountId: string
  nickname?: string
  staleError: string
  cachedAt?: number
}

export interface AccountOrderEntry {
  id: string
  nickname?: string
}

const accountOrderByProvider = new Map<string, AccountOrderEntry[]>()
const staleByProvider = new Map<string, Map<string, StaleCreditInfo>>()
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export function recordAccountOrder(provider: string, accounts: any[]): void {
  if (!provider || !Array.isArray(accounts)) return
  accountOrderByProvider.set(
    provider,
    accounts
      .filter((a) => a && typeof a.id === "string")
      .map((a) => ({
        id: a.id,
        ...(typeof a.nickname === "string" ? { nickname: a.nickname } : {}),
      })),
  )
  emit()
}

export function recordCreditsResult(provider: string, accounts: any[]): void {
  if (!provider || !Array.isArray(accounts)) return
  const map = new Map<string, StaleCreditInfo>()
  for (const row of accounts) {
    if (!row || typeof row.accountId !== "string") continue
    if (typeof row.staleError === "string" && row.staleError.trim()) {
      map.set(row.accountId, {
        accountId: row.accountId,
        ...(typeof row.nickname === "string" ? { nickname: row.nickname } : {}),
        staleError: row.staleError.trim(),
        ...(typeof row.cachedAt === "number" ? { cachedAt: row.cachedAt } : {}),
      })
    }
  }
  staleByProvider.set(provider, map)
  emit()
}

export function getProviderOrder(provider: string): AccountOrderEntry[] {
  return accountOrderByProvider.get(provider) ?? []
}

export function getProviderStaleCredits(provider: string): Map<string, StaleCreditInfo> {
  return staleByProvider.get(provider) ?? new Map()
}

export function subscribeCreditsStale(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetCreditsStaleForTest(): void {
  accountOrderByProvider.clear()
  staleByProvider.clear()
}
