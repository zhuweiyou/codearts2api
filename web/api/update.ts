const API = "/admin/update/api"
export const UPDATE_STATUS_EVENT = "codearts2api:update-status"

export type UpdatePhase = "idle" | "checking" | "downloading" | "building" | "applying" | "ready" | "success" | "failed"

export interface UpdateRelease {
  tag: string
  version: string
  name: string
  body: string
  url?: string
  publishedAt?: string
}

export interface AppCommit {
  sha: string
  shortSha: string
  message: string
  date?: string
}

export interface UpdateState {
  currentVersion: string
  proxy: string
  phase: UpdatePhase
  updateAvailable: boolean
  sourceUpdateSupported: boolean
  latest?: UpdateRelease
  appBranch?: string
  currentAppCommit?: string
  latestApp?: AppCommit
  installedTag?: string
  message?: string
  error?: string
  checkedAt?: string
  updatedAt?: string
}

export interface UpstreamCommit {
  sha: string
  shortSha: string
  message: string
  date?: string
}

export interface UpstreamState {
  currentVersion: string
  proxy: string
  phase: UpdatePhase
  updateAvailable: boolean
  sourceUpdateSupported: boolean
  currentUpstream?: string
  latestUpstream?: UpstreamCommit
  upstreamUpdateAvailable?: boolean
  message?: string
  error?: string
  checkedAt?: string
  updatedAt?: string
}

async function request<T = UpdateState>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(API + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error((data as any)?.error || `HTTP ${response.status}`)
  return data as T
}

export const getUpdateStatus = () => request("/")
export const checkForUpdates = () => request("/check", { method: "POST" })
export const applyUpdate = () => request("/apply", { method: "POST" })
export const saveUpdateProxy = (proxy: string) => request("/proxy", { method: "PUT", body: JSON.stringify({ proxy }) })
export const saveUpdateBranch = (branch: string) =>
  request("/branch", { method: "PUT", body: JSON.stringify({ branch }) })

export const getUpstreamStatus = () => request<UpstreamState>("/upstream")
export const checkUpstream = () => request<UpstreamState>("/upstream/check", { method: "POST" })
export const applyUpstream = () => request<UpstreamState>("/upstream/apply", { method: "POST" })
