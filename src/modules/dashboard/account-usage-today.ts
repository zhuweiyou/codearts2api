/**
 * 「今日已用」：读本地 token-ledger（真实、实时），按账号聚合当日请求数与 token 量。
 *
 * 用途：上游个别渠道（如 Raccoon）余额接口滞后/不扣减时，界面余额看起来「卡住」；
 * 本指标来自本机记账，随消耗实时变化，供展示侧并列显示以消除误解。
 */
import { readFile } from "node:fs/promises"
import { join } from "node:path"

export interface AccountUsageToday {
  requests: number
  tokens: number
}

function utc8DayKey(now = Date.now()): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10)
}

export async function readAccountUsageToday(home: string): Promise<Record<string, AccountUsageToday>> {
  const byId: Record<string, AccountUsageToday> = {}
  let ledger: any
  try {
    ledger = JSON.parse(await readFile(join(home, "jet-hub", "token-ledger.json"), "utf8"))
  } catch {
    return {}
  }
  const days = ledger?.days ?? ledger
  const day = days?.[utc8DayKey()]
  const accounts = day?.accounts ?? day
  if (!accounts || typeof accounts !== "object") return {}
  for (const [key, value] of Object.entries(accounts as Record<string, any>)) {
    // key 形如 gateway|raccoon|raccoon-xxxx|model 或 raccoon|raccoon-xxxx|model
    const parts = String(key).split("|")
    const accountId = parts.find((p) => /-[0-9a-f]{8}$/.test(p)) ?? parts[1]
    if (!accountId) continue
    const requests = Number(value?.requests) || 0
    const tokens =
      (Number(value?.inputTokens) || 0) + (Number(value?.cacheReadTokens) || 0) + (Number(value?.outputTokens) || 0)
    const slot = (byId[accountId] ??= { requests: 0, tokens: 0 })
    slot.requests += requests
    slot.tokens += tokens
  }
  // 以**昵称**为键返回：渠道页卡片标题即昵称，便于展示侧匹配（ref 后缀与账号 id 不一致）。
  const nicknames: Record<string, string> = {}
  try {
    const cache = JSON.parse(await readFile(join(home, "credits-cache.json"), "utf8"))
    for (const pv of Object.values(cache?.providers ?? {})) {
      for (const [id, av] of Object.entries((pv as any)?.accounts ?? {})) {
        const nick = (av as any)?.nickname
        if (typeof nick === "string" && nick.length > 0) nicknames[id] = nick
      }
    }
  } catch {
    // 无缓存时回退账号 id
  }
  const out: Record<string, AccountUsageToday> = {}
  for (const [id, usage] of Object.entries(byId)) out[nicknames[id] ?? id] = usage
  return out
}
