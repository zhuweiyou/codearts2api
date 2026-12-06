/**
 * DuMate（搭子）渠道接口（`/admin/dumate/api`）。
 *
 * 字段刻意与上游 `AccountCard` 对齐 —— 前端拿到就能按同一套 `dim-jh-metaRow`
 * 渲染「凭据 / 有效期 / 积分」，不需要在组件里再做一层换算。
 */

const API = "/admin/dumate/api"

/** 一个账号（视图；Cookie 本体永不回传）。 */
export interface DumateAccount {
  id: string
  name: string
  enabled: boolean
  /** 「凭据」一行。 */
  credentialRef: string
  /** 「有效期」一行（0 = 未知）。 */
  expiresAt: number
  refreshable: boolean
  lastError: string
  /** 「积分」一行：插件自己查的余额（30 分钟刷新一次）。 */
  credits: {
    remaining: number
    used: number
    granted: number
    /** 资源包明细（分档显示要用 expireAt / active / remaining）。 */
    packages: Array<{ remaining: number; total: number; expireAt: number; active: boolean; name: string }>
    at: number
  } | null
  checkin: { todayDone: boolean; points: number; at: number } | null
  /** 冷却截止时刻（0 = 未冷却）。 */
  cooldownUntil: number
}

export interface DumateModel {
  id: string
  name: string
  enabled: boolean
  context: number
  maxOutput: number
  vision: boolean
}

export interface DumateState {
  accounts: DumateAccount[]
  models: DumateModel[]
  settings: Record<string, unknown>
  summary: Record<string, unknown>
  window: { expiryDays: number; imminentDays: number }
  /** 渠道总开关（关闭 = 全部模型下架，账号与凭据保持原样）。 */
  channelEnabled: boolean
  statePath: string
  /** 插件 API 是否可用（false = 只读，签到 / 开关不可用）。 */
  live: boolean
}

async function request<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data && (data as any).error) || "HTTP " + res.status)
  return data as T
}

/** 一次拉齐：账号 + 模型 + 设置 + 分档窗口。 */
export const getState = () => request<DumateState>("/state")

export const addAccount = (cookie: string, name: string) =>
  request<{ account: unknown }>("/accounts", { method: "POST", body: JSON.stringify({ cookie, name }) })

export const updateAccount = (id: string, patch: { enabled?: boolean; name?: string }) =>
  request<{ account: unknown }>("/accounts/" + encodeURIComponent(id), {
    method: "PATCH",
    body: JSON.stringify(patch),
  })

export const removeAccount = (id: string) =>
  request<{ removed: string }>("/accounts/" + encodeURIComponent(id), { method: "DELETE" })

/** 卡片「重测」：验 Cookie 还能换 token（不烧对话额度）。 */
export const retestAccount = (id: string) =>
  request<{ ok: boolean; expiresAt: number; error?: string }>("/accounts/" + encodeURIComponent(id) + "/retest", {
    method: "POST",
    body: JSON.stringify({}),
  })

/** 卡片级签到。 */
export const checkinAccount = (id: string) =>
  request<{ ok: boolean; points?: number; message?: string }>("/accounts/" + encodeURIComponent(id) + "/checkin", {
    method: "POST",
    body: JSON.stringify({}),
  })

/** 页头「一键领取积分」。 */
export const checkinAll = () =>
  request<{ ok: boolean; results?: Array<{ accountId: string; ok: boolean; points?: number; message?: string }> }>(
    "/checkin-all",
    { method: "POST", body: JSON.stringify({}) },
  )

/** 页头「刷新积分」：回源拉余额 + 签到状态。 */
export const refreshBalance = () =>
  request<{ ok: boolean; results?: unknown[] }>("/balance-refresh", { method: "POST", body: JSON.stringify({}) })

/** 卡片「重置」/ 页头「重置所有」：清冷却（不传 id = 全清）。 */
export const clearCooldown = (id?: string) =>
  request<{ ok: boolean; cleared?: number }>("/cooldown/clear", {
    method: "POST",
    body: JSON.stringify(id === undefined ? {} : { id }),
  })

/** 模型开关（批量传 id，服务端逐条转给插件）。 */
export const setModels = (modelIds: string[], disabled: boolean) =>
  request<DumateState>("/models", { method: "PATCH", body: JSON.stringify({ modelIds, disabled }) })

/**
 * 账号排序：卡片拖动结束后提交完整顺序。
 *
 * `orderedIds` 必须是当前全部账号的 id 顺序 —— 服务端会拒绝"少一个"的提交
 * （拖动期间列表变过就报错，而不是留下一个半截顺序）。
 */
export const reorderAccounts = (orderedIds: string[]) =>
  request<DumateState>("/accounts/reorder", { method: "POST", body: JSON.stringify({ orderedIds }) })

/** 分档窗口（临期 / 短期天数）。 */ export const setWindow = (expiryDays: number, imminentDays: number) =>
  request<{ window: { expiryDays: number; imminentDays: number } }>("/window", {
    method: "POST",
    body: JSON.stringify({ expiryDays, imminentDays }),
  })

/**
 * 渠道总开关。
 *
 * 关闭 = 全部模型下架（记下快照）；打开 = 按快照恢复（用户手工关掉的仍关着）。
 * 账号与 Cookie 一律不动。
 */
export const setChannelEnabled = (enabled: boolean) =>
  request<DumateState>("/channel", { method: "POST", body: JSON.stringify({ enabled }) })
