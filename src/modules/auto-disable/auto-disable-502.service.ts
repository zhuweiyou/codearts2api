/**
 * HTTP 502 自动禁用账号服务：
 * - 当积分查询或上游请求识别到 HTTP 502 时，自动调用 Jet Hub 的 `account.update`
 *   将对应账号置为停用（`enabled: false`），避免坏号持续被选中或拖慢请求。
 */

import { credentialRef } from "@deepseek-ai/dsh-credentials"
import { join } from "node:path"

import { readJson } from "../../core/fs-store.ts"

const HTTP_502_PATTERNS: RegExp[] = [
  /^\s*(?:http\s*)?502\b/i,
  /\bhttp(?:\s+status)?\s*[:=]?\s*502\b/i,
  /\bstatus(?:\s*code)?\s*[:=]?\s*502\b/i,
  /\b502\s+bad\s+gateway\b/i,
  /\bbad\s+gateway\s*\(?502\)?/i,
  /\bcode\s*[:=]?\s*502\b/i,
  /(?:返回|状态码|错误码|响应)\s*[:：]?\s*502\b/,
]

/** 判断错误文案是否明确代表 HTTP 502（避免把时间戳、端口号、积分数值误判为 502）。 */
export function isHttp502Error(message: unknown): boolean {
  if (typeof message !== "string") return false
  const text = message.trim()
  if (!text) return false
  return HTTP_502_PATTERNS.some((re) => re.test(text))
}

/** 从 RequestInit / Request 中提取 Bearer Token（不存在时返回 undefined）。 */
export function extractBearerToken(input: Parameters<typeof fetch>[0], init?: RequestInit): string | undefined {
  let auth: string | null = null
  if (init?.headers) {
    auth = new Headers(init.headers).get("authorization")
  }
  if (!auth && input instanceof Request) {
    auth = input.headers.get("authorization")
  }
  if (!auth) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim())
  return match?.[1]
}

export interface AutoDisable502Options {
  home: string
  disableAccount: (accountId: string) => Promise<void>
  resolveCredential?: (ref: string) => Promise<string | undefined>
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
}

export interface AutoDisable502Service {
  disableAccountOn502(info: { accountId: string; provider?: string; reason: string }): Promise<boolean>
  disableRaccoonByTokenOn502(info: { accessToken: string; url?: string; reason?: string }): Promise<boolean>
}

export function createAutoDisable502Service(options: AutoDisable502Options): AutoDisable502Service {
  const stateFile = join(options.home, "jet-hub", "state.json")
  const inflight = new Set<string>()

  async function listAccountsFromState(): Promise<any[]> {
    const state = await readJson(stateFile)
    const raw = state?.accounts
    if (Array.isArray(raw)) return raw
    if (raw && typeof raw === "object") return Object.values(raw)
    return []
  }

  async function disableAccountOn502(info: { accountId: string; provider?: string; reason: string }): Promise<boolean> {
    const accountId = info.accountId.trim()
    if (!accountId || inflight.has(accountId)) return false
    inflight.add(accountId)
    try {
      const accounts = await listAccountsFromState()
      const hit = accounts.find((a) => a && a.id === accountId)
      if (hit && hit.enabled === false) {
        return false
      }
      await options.disableAccount(accountId)
      const label = info.provider ? `${info.provider}/${accountId}` : accountId
      options.logger?.warn?.(`[auto-disable] 识别到 502，已自动禁用账号 ${label}：${info.reason}`)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      options.logger?.warn?.(`[auto-disable] 自动禁用账号 ${accountId} 失败：${msg}`)
      return false
    } finally {
      inflight.delete(accountId)
    }
  }

  async function disableRaccoonByTokenOn502(info: {
    accessToken: string
    url?: string
    reason?: string
  }): Promise<boolean> {
    const token = info.accessToken.trim()
    if (!token || !options.resolveCredential) return false
    try {
      const accounts = await listAccountsFromState()
      const raccoonEnabled = accounts.filter(
        (a) => a && a.provider === "raccoon" && a.enabled !== false && typeof a.credentialRef === "string",
      )
      for (const acc of raccoonEnabled) {
        let rawValue: string | undefined
        try {
          rawValue = await options.resolveCredential(acc.credentialRef)
        } catch {
          continue
        }
        if (!rawValue) continue
        try {
          const parsed = JSON.parse(rawValue)
          if (parsed && typeof parsed.access_token === "string" && parsed.access_token === token) {
            const reason = info.reason || (info.url ? `上游返回 HTTP 502（${info.url}）` : "上游返回 HTTP 502")
            return await disableAccountOn502({ accountId: acc.id, provider: "raccoon", reason })
          }
        } catch {
          continue
        }
      }
      return false
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      options.logger?.warn?.(`[auto-disable] 反查 Raccoon 502 账号失败：${msg}`)
      return false
    }
  }

  return {
    disableAccountOn502,
    disableRaccoonByTokenOn502,
  }
}

/** 将 cordis ctx.credentials 适配成 resolveCredential 回调。 */
export function createCredentialResolver(ctx: any): ((ref: string) => Promise<string | undefined>) | undefined {
  const credentials = ctx?.credentials
  if (!credentials || typeof credentials.resolve !== "function") return undefined
  return async (ref: string) => {
    const resolved = await credentials.resolve(credentialRef(ref))
    return typeof resolved?.value === "string" ? resolved.value : undefined
  }
}
