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

/** 目录 + 账号限流 → 逐模型状态。 */
function summarize(models: any[], accounts: any[], now: number) {
  const list = Array.isArray(accounts) ? accounts : []
  const enabled = list.filter((a) => a.enabled !== false)
  return (Array.isArray(models) ? models : []).map((m) => {
    const id = String(m.id)
    const limits: { accountId: string; resetAt: number }[] = []
    for (const acc of enabled) {
      const raw = acc.modelRateLimits
      if (raw === null || typeof raw !== "object") continue
      const at = raw[id]
      if (typeof at === "number" && Number.isFinite(at) && at > now)
        limits.push({ accountId: String(acc.id), resetAt: at })
    }
    const limitedAccounts = limits.length
    const usableAccounts = Math.max(0, enabled.length - limitedAccounts)
    const nextResetAt = limits.length > 0 ? Math.min(...limits.map((l) => l.resetAt)) : null
    let state: string
    if (m.dead === true) state = "dead"
    else if (m.disabled === true) state = "off"
    else if (enabled.length === 0) state = "ok"
    else if (usableAccounts > 0) state = limitedAccounts > 0 ? "partial" : "ok"
    else state = "limited"
    return {
      id,
      name: String(m.name ?? m.id),
      // ⚠️ 模型说明**照实透传**：会员 / 订阅专用模型的限制原因由上游写在这里
      //    （例如「该模型仅限有效订阅用户使用」），面板据此标注「会员专享」。
      //    `model.list` 不透出 `accessible` / `subscriptionPriority`，说明文字是
      //    目前唯一能拿到限制原因的字段。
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
  const counts: any = { total: rows.length, ok: 0, partial: 0, limited: 0, unavailable: 0, off: 0, dead: 0, usable: 0 }
  for (const r of rows) if (counts[r.state] !== undefined) counts[r.state] += 1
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
  /**
   * DuMate（第三方插件渠道）的 service。
   *
   * ⚠️ 它的模型开关**不走** `model.setDisabled`：那是上游
   * `dsh-providers-hub` 的黑名单，而 `dumate` 的 `listModels` 由第三方插件
   * 现场生成、只认它自己 `state.json.models[id] !== false`。实测走上游 RPC
   * 会「成功返回但目录一条不少」⇒ 必须转发给插件。见 `dumate.service.ts`。
   */
  dumate?: {
    live: boolean
    state: () => Promise<{
      accounts: Array<{ id: string; name: string; enabled: boolean }>
      models: Array<{
        id: string
        name: string
        enabled: boolean
        context: number
        maxOutput: number
        vision: boolean
      }>
    }>
    setModels: (input: { modelIds: unknown; disabled: unknown }) => Promise<unknown>
  }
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

  async function overview(provider: string) {
    if (!provider) throw new ModelsError(400, "provider 必填")
    const isAggregate = AGGREGATE_PROVIDERS.has(provider)

    /**
     * DuMate：目录与开关都在第三方插件的 `state.json` 里，与上游黑名单无关。
     * 这里把它折成和上游**同形状**的 overview，于是「可用模型」那个 Tab、
     * 计数、开关状态对 dumate 也全部正确（否则会显示「全部已打开」而实际关着）。
     *
     * 搭子没有「账号级模型限流」（它的限流是账号级 429 冷却），故每个模型的
     * `state` 只有 `ok` / `off` 两种，`usableAccounts` 取启用账号数。
     */
    if (provider === "dumate" && options.dumate?.live === true) {
      const state = await options.dumate.state()
      /**
       * ⚠️ **不能**用上游 `account.list` 取账号数：那是
       * `dsh-providers-hub` 的账号池，`dumate` 的账号存在第三方插件的
       * `state.json` 里 ⇒ 上游会返回 `{accounts: []}`，界面于是把 22 个模型
       * 全标成「无账号」（真实踩过）。
       */
      const accounts = state.accounts
      const enabledCount = accounts.filter((account) => account.enabled).length
      const rows = state.models.map((model) => ({
        id: model.id,
        name: model.name,
        disabled: !model.enabled,
        dead: false,
        isFree: false,
        state: model.enabled ? "ok" : "off",
        limitedAccounts: 0,
        usableAccounts: enabledCount,
        enabledAccounts: enabledCount,
        nextResetAt: null,
      }))
      return {
        provider,
        now: Date.now(),
        models: rows,
        counts: summarizeCounts(rows),
        accounts: accounts.map((account) => ({
          id: account.id,
          nickname: account.name || account.id,
          enabled: account.enabled,
        })),
        accountsError: null,
        providerStatus: null,
      }
    }

    const value = await rpc("model.list", { provider })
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
    // DuMate：写插件自己的 state.json.models（上游黑名单对它零作用，见 options.dumate 注释）。
    if (provider === "dumate" && options.dumate?.live === true) {
      await options.dumate.setModels({ modelIds: [modelId], disabled })
      logger?.info?.(`[models] ${disabled ? "关闭" : "打开"} ${provider}/${modelId}（插件侧）`)
      return { ok: true, warnings: [] }
    }
    const value = await rpc("model.setDisabled", { provider, modelId, disabled })
    logger?.info?.(`[models] ${disabled ? "关闭" : "打开"} ${provider}/${modelId}`)
    return { ok: true, warnings: value?.warnings ?? [] }
  }

  async function toggleMany({ provider, modelIds, disabled }: any) {
    if (!provider || !Array.isArray(modelIds) || modelIds.length === 0)
      throw new ModelsError(400, "provider 与 modelIds（非空数组）必填")
    if (typeof disabled !== "boolean") throw new ModelsError(400, "disabled 必须是布尔值")
    if (provider === "dumate" && options.dumate?.live === true) {
      await options.dumate.setModels({ modelIds, disabled })
      logger?.info?.(`[models] ${provider} 批量${disabled ? "关闭" : "打开"} ${modelIds.length} 个（插件侧）`)
      return { ok: true, warnings: [] }
    }
    const value = await rpc("model.setDisabledMany", { provider, modelIds, disabled })
    logger?.info?.(`[models] ${provider} 批量${disabled ? "关闭" : "打开"} ${modelIds.length} 个`)
    return { ok: true, warnings: value?.warnings ?? [] }
  }

  return { list, overview, status, toggle, toggleMany }
}

export type ModelsService = ReturnType<typeof createModelsService>
