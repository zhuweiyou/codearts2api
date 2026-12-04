/**
 * 按账号聚合近 1 天 / 7 天 / 30 天 Token 消耗量（读取 jet-hub/token-ledger.json）。
 *
 * 口径与上游 token-ledger.js 保持一致：
 * - 跳过 AGGREGATE_PROVIDERS（aggregate / jet-hub-auto），避免聚合层与真实渠道层双计；
 * - 总量 = inputTokens + cacheReadTokens + outputTokens（缓存写入不重复计入）；
 * - 日界按 UTC+8（与上游 token-ledger 落盘键一致）。
 */

import { join } from "node:path"

import { utc8Day } from "../../core/day.ts"
import { readJson } from "../../core/fs-store.ts"
import { AGGREGATE_PROVIDERS } from "../../core/upstream.ts"

export interface AccountTokenWindow {
  d1: number
  d7: number
  d30: number
}

export interface AccountTokenSummary {
  today: string
  accounts: Record<string, AccountTokenWindow>
  byProvider: Record<string, Record<string, AccountTokenWindow>>
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0
}

function bucketTotalTokens(bucket: any): number {
  if (!bucket || typeof bucket !== "object") return 0
  if (typeof bucket.totalTokens === "number" && Number.isFinite(bucket.totalTokens) && bucket.totalTokens >= 0) {
    return bucket.totalTokens
  }
  return num(bucket.inputTokens) + num(bucket.cacheReadTokens) + num(bucket.outputTokens)
}

/** 从已读取的 token-ledger 文档中汇总每个账号 1 天 / 7 天 / 30 天的 token 消耗量。 */
export function aggregateAccountTokens(doc: any, today = utc8Day()): AccountTokenSummary {
  const accounts: Record<string, AccountTokenWindow> = {}
  const byProvider: Record<string, Record<string, AccountTokenWindow>> = {}
  if (!doc || !doc.days || typeof doc.days !== "object") {
    return { today, accounts, byProvider }
  }

  const anchor = Date.parse(`${today}T00:00:00+08:00`)
  const start7 = utc8Day(new Date(anchor - 6 * 86_400_000))
  const start30 = utc8Day(new Date(anchor - 29 * 86_400_000))

  for (const [date, entries] of Object.entries<any>(doc.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < start30 || date > today) continue
    if (!entries || typeof entries !== "object") continue
    const in1 = date === today
    const in7 = date >= start7

    for (const [bucketKey, bucket] of Object.entries<any>(entries)) {
      const parts = String(bucketKey).split("|")
      if (parts.length !== 4) continue
      const provider = parts[1]
      const accountId = parts[2]
      if (!provider || !accountId || AGGREGATE_PROVIDERS.has(provider)) continue

      const tokens = bucketTotalTokens(bucket)
      if (tokens <= 0) continue

      const accEntry = accounts[accountId] ?? (accounts[accountId] = { d1: 0, d7: 0, d30: 0 })
      const provMap = byProvider[provider] ?? (byProvider[provider] = {})
      const provAccEntry = provMap[accountId] ?? (provMap[accountId] = { d1: 0, d7: 0, d30: 0 })

      accEntry.d30 += tokens
      provAccEntry.d30 += tokens
      if (in7) {
        accEntry.d7 += tokens
        provAccEntry.d7 += tokens
      }
      if (in1) {
        accEntry.d1 += tokens
        provAccEntry.d1 += tokens
      }
    }
  }

  return { today, accounts, byProvider }
}

/** 读取 <dataDir>/jet-hub/token-ledger.json 并汇总各账号 1/7/30 天 token 用量。 */
export async function readAccountTokenUsage(dataDir: string, today = utc8Day()): Promise<AccountTokenSummary> {
  const doc = await readJson(join(dataDir, "jet-hub", "token-ledger.json"))
  return aggregateAccountTokens(doc, today)
}
