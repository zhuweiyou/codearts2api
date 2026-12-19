import { AppError } from "../../core/errors.ts"
import type { Logger } from "../../core/types.ts"
import { AGGREGATE_PROVIDERS } from "../../core/upstream.ts"

/**
 * 供应商「可用模型」领域服务。
 *
 * 上游只有两个原始事实源（model.list 目录 / account.list 的 modelRateLimits），
 * “模型能不能用”必须按账号聚合 —— 这是本模块唯一的业务判断。
 */
export class ModelsError extends AppError {
  constructor(status: number, message: string) {
    super(status, "models", message)
  }
}

// 先提示需要排查的目录故障，再提示权限问题。只有额度和冷却可以按时间恢复。
const restrictionPriority = ["catalog-failed", "unavailable", "membership", "quota"]

/** 目录 + 账号限流 → 逐模型状态。 */
function summarize(models: any[], accounts: any[], now: number) {
  const list = Array.isArray(accounts) ? accounts : []
  const enabled = list.filter((a) => a.enabled !== false)
  return (Array.isArray(models) ? models : []).map((m) => {
    const id = String(m.id)
    // 同一个账号可能同时受目录权限和运行时冷却限制，只扣一次。
    const restrictions = new Map<string, { reason: string; resetAt?: number }>()
    for (const rule of Array.isArray(m.accountRestrictions) ? m.accountRestrictions : []) {
      const id = rule?.accountId
      if ((typeof id === "string" || Number.isFinite(id)) && restrictionPriority.includes(rule.reason))
        restrictions.set(String(id), rule)
    }
    const reasons = new Set<string>()
    const resets: number[] = []
    let limitedAccounts = 0
    for (const acc of enabled) {
      const rule = restrictions.get(String(acc.id))
      const at = acc.modelRateLimits?.[id]
      const cooldown = typeof at === "number" && Number.isFinite(at) && at > now ? at : 0
      if (!rule && !cooldown) continue
      limitedAccounts++
      if (rule) reasons.add(rule.reason)
      // 会员限制没有已知的恢复时间。额度和冷却重叠时取该账号较晚的时间。
      if (!rule) resets.push(cooldown)
      else if (
        rule.reason === "quota" &&
        typeof rule.resetAt === "number" &&
        Number.isFinite(rule.resetAt) &&
        rule.resetAt > now
      )
        resets.push(Math.max(rule.resetAt, cooldown))
    }
    const restriction = restrictionPriority.find((reason) => reasons.has(reason))
    const usableAccounts = Math.max(0, enabled.length - limitedAccounts)
    // 全部受限和部分受限共用同一判定，避免把单个账号的时间挂在会员或故障标签旁。
    const timed = !restriction || restriction === "quota"
    const nextResetAt = timed && resets.length > 0 ? Math.min(...resets) : null
    let state: string
    if (m.dead === true) state = "dead"
    else if (m.disabled === true) state = "off"
    else if (enabled.length === 0) state = "ok"
    else if (usableAccounts > 0) state = limitedAccounts > 0 ? "partial" : "ok"
    else state = restriction ? "restricted" : "limited"
    return {
      id,
      name: String(m.name ?? m.id),
      ...(restriction ? { restriction } : {}),
      ...(typeof m.description === "string" && m.description.trim() ? { description: m.description } : {}),
      disabled: m.disabled === true,
      dead: m.dead === true,
      isFree: m.isFree === true || m.free === true,
      state,
      limitedAccounts,
      usableAccounts,
      enabledAccounts: enabled.length,
      nextResetAt,
    }
  })
}

function summarizeCounts(rows: any[]) {
  const counts: any = {
    total: rows.length,
    ok: 0,
    partial: 0,
    partialRestricted: 0,
    limited: 0,
    restricted: 0,
    unavailable: 0,
    off: 0,
    dead: 0,
    usable: 0,
  }
  for (const r of rows) {
    if (counts[r.state] !== undefined) counts[r.state] += 1
    if (r.state === "partial" && r.restriction) counts.partialRestricted++
  }
  counts.partialLimited = counts.partial - counts.partialRestricted
  counts.usable = counts.ok + counts.partial
  return counts
}

function isAllowedCandidate(candidate: any): boolean {
  return candidate?.state === "allowed" || (candidate?.state === undefined && candidate?.rejected !== true)
}

/** 从 `aggregate.catalog` 提取每个虚拟模型及 `auto` 的参与渠道数 / 总候选渠道数（按 provider 去重）。 */
function summarizeAggregateChannels(catalog: any): Map<string, { activeChannels: number; totalChannels: number }> {
  const byModel = new Map<string, { activeChannels: number; totalChannels: number }>()
  const entries = Array.isArray(catalog?.models) ? catalog.models : []
  if (entries.length === 0) return byModel

  const totalProviders = new Set<string>()
  const activeProviders = new Set<string>()

  for (const entry of entries) {
    const key = typeof entry?.canonicalId === "string" ? entry.canonicalId : ""
    const candidates = Array.isArray(entry?.candidates) ? entry.candidates : []
    const modelTotalProviders = new Set<string>()
    const modelActiveProviders = new Set<string>()
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]
      const rawProvider = typeof candidate?.provider === "string" ? candidate.provider : ""
      const providerKey = rawProvider || `#${i}`
      modelTotalProviders.add(providerKey)
      if (rawProvider) totalProviders.add(rawProvider)
      if (isAllowedCandidate(candidate)) {
        modelActiveProviders.add(providerKey)
        if (rawProvider) activeProviders.add(rawProvider)
      }
    }
    if (key) byModel.set(key, { activeChannels: modelActiveProviders.size, totalChannels: modelTotalProviders.size })
  }

  byModel.set("auto", { activeChannels: activeProviders.size, totalChannels: totalProviders.size })
  return byModel
}

export interface ModelsServiceOptions {
  rpc: (method: string, payload?: any) => Promise<any>
  logger?: Logger
}

export function createModelsService(options: ModelsServiceOptions) {
  const rpc = options.rpc
  const logger = options.logger ?? console
  if (typeof rpc !== "function") throw new Error("models service 需要 rpc 依赖")

  async function list(provider: string) {
    if (!provider) throw new ModelsError(400, "provider 必填")
    const value = await rpc("model.list", { provider })
    return { provider, models: Array.isArray(value?.models) ? value.models : [] }
  }

  async function overview(provider: string, force = false) {
    if (!provider) throw new ModelsError(400, "provider 必填")
    const isAggregate = AGGREGATE_PROVIDERS.has(provider)
    const value = await rpc("model.list", force ? { provider, force: true } : { provider })
    const models = Array.isArray(value?.models) ? value.models : []
    const now = Date.now()
    const [accountsRes, statusRes, aggCatalogRes] = await Promise.all([
      isAggregate ? Promise.resolve({ accounts: [] }) : rpc("account.list", { provider }).catch(() => null),
      rpc("provider.status", { providers: [provider] }).catch(() => null),
      provider === "aggregate" ? rpc("aggregate.catalog", {}).catch(() => null) : Promise.resolve(null),
    ])
    const accounts = isAggregate ? [] : Array.isArray(accountsRes?.accounts) ? accountsRes.accounts : []
    const channelStats = aggCatalogRes ? summarizeAggregateChannels(aggCatalogRes) : null
    const rows = summarize(models, accounts, now).map((row) => {
      const stats = channelStats?.get(row.id)
      if (!stats) return row
      const state = isAggregate && row.state === "ok" && stats.activeChannels === 0 ? "unavailable" : row.state
      return { ...row, ...stats, state }
    })
    return {
      provider,
      isAggregate,
      ...(force ? { refreshMode: value?.refreshMode ?? "list" } : {}),
      now,
      models: rows,
      counts: summarizeCounts(rows),
      accounts: accounts.map((a: any) => ({
        id: String(a.id),
        nickname: String(a.nickname ?? a.id),
        enabled: a.enabled !== false,
      })),
      accountsError: !isAggregate && accountsRes === null ? "账号列表读取失败（限流状态不可用）" : null,
      providerStatus: statusRes?.statuses?.[provider] ?? null,
    }
  }

  async function status(providers: string[]) {
    const value = await rpc("provider.status", { providers })
    return { statuses: value?.statuses ?? {} }
  }

  async function toggle({ provider, modelId, disabled }: any) {
    if (!provider || !modelId) throw new ModelsError(400, "provider 与 modelId 必填")
    if (typeof disabled !== "boolean") throw new ModelsError(400, "disabled 必须是布尔值（上游不做默认值猜测）")
    const value = await rpc("model.setDisabled", { provider, modelId, disabled })
    logger?.info?.(`[models] ${disabled ? "关闭" : "打开"} ${provider}/${modelId}`)
    return { ok: true, warnings: value?.warnings ?? [] }
  }

  async function toggleMany({ provider, modelIds, disabled }: any) {
    if (!provider || !Array.isArray(modelIds) || modelIds.length === 0)
      throw new ModelsError(400, "provider 与 modelIds（非空数组）必填")
    if (typeof disabled !== "boolean") throw new ModelsError(400, "disabled 必须是布尔值")
    const value = await rpc("model.setDisabledMany", { provider, modelIds, disabled })
    logger?.info?.(`[models] ${provider} 批量${disabled ? "关闭" : "打开"} ${modelIds.length} 个`)
    return { ok: true, warnings: value?.warnings ?? [] }
  }

  return { list, overview, status, toggle, toggleMany }
}

export type ModelsService = ReturnType<typeof createModelsService>
