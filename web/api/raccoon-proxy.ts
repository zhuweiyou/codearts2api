/** Raccoon (商汤) 代理池管理 API 客户端。 */

export type ProxyStrategy = "account-balanced" | "round-robin" | "random"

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
  assignedAccounts?: AssignedAccountRef[]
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
  accounts?: RaccoonAccountBindingView[]
}

export interface ProxyTestResult {
  id: string
  ok: boolean
  status?: number
  latencyMs: number
  error?: string
}

const BASE = "/admin/raccoon-proxy/api"

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const data: any = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data?.error?.message ?? data?.error ?? `HTTP ${response.status}`)
  }
  return data as T
}

export function getRaccoonProxyPool(signal?: AbortSignal): Promise<RaccoonProxyPoolStatus> {
  return request<RaccoonProxyPoolStatus>("/", { signal })
}

export function updateRaccoonProxySettings(patch: {
  enabled?: boolean
  strategy?: ProxyStrategy
  fallbackDirect?: boolean
  rebalanceOnFailure?: boolean
  cooldownMs?: number
}): Promise<RaccoonProxyPoolStatus> {
  return request<RaccoonProxyPoolStatus>("/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function addRaccoonProxy(input: {
  url: string
  name?: string
  enabled?: boolean
}): Promise<{ entry: RaccoonProxyView; status: RaccoonProxyPoolStatus }> {
  return request("/proxies", {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export function importRaccoonProxies(text: string): Promise<{
  added: number
  skipped: number
  errors: string[]
  status: RaccoonProxyPoolStatus
}> {
  return request("/proxies/import", {
    method: "POST",
    body: JSON.stringify({ text }),
  })
}

export function updateRaccoonProxy(
  id: string,
  patch: { url?: string; name?: string; enabled?: boolean },
): Promise<RaccoonProxyPoolStatus> {
  return request(`/proxies/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function deleteRaccoonProxy(id: string): Promise<RaccoonProxyPoolStatus> {
  return request(`/proxies/${encodeURIComponent(id)}`, {
    method: "DELETE",
  })
}

export function setRaccoonAccountBinding(accountId: string, proxyIds: string[]): Promise<RaccoonProxyPoolStatus> {
  return request(`/bindings/${encodeURIComponent(accountId)}`, {
    method: "PUT",
    body: JSON.stringify({ proxyIds }),
  })
}

export function testRaccoonProxy(id: string): Promise<{ result: ProxyTestResult; status: RaccoonProxyPoolStatus }> {
  return request(`/proxies/${encodeURIComponent(id)}/test`, {
    method: "POST",
  })
}

export function testAllRaccoonProxies(): Promise<{ results: ProxyTestResult[]; status: RaccoonProxyPoolStatus }> {
  return request("/proxies/test-all", {
    method: "POST",
  })
}

export function resetRaccoonProxyHealth(id?: string): Promise<RaccoonProxyPoolStatus> {
  return request("/health/reset", {
    method: "POST",
    body: JSON.stringify(id ? { id } : {}),
  })
}
