export interface VersionUpstreamInfo {
  packageName: string
  version: string | null
  commit: string | null
  shortCommit: string | null
}

export interface VersionCurrentInfo {
  version: string
  displayVersion: string
  isRelease: boolean
  revision: string | null
  shortRevision: string | null
  upstream: VersionUpstreamInfo
}

export interface VersionReleaseInfo {
  tagName: string
  version: string
  name: string
  publishedAt: string
  htmlUrl: string
  notes: string
}

export interface VersionStatus {
  current: VersionCurrentInfo
  latest: VersionReleaseInfo | null
  hasUpdate: boolean
  checkedAt: string | null
  checkStatus: "idle" | "ok" | "error"
  checkError: string | null
}

export interface FetchVersionStatusOptions {
  check?: boolean
  fresh?: boolean
  signal?: AbortSignal
}

export async function fetchVersionStatus(options: FetchVersionStatusOptions = {}): Promise<VersionStatus> {
  const params = new URLSearchParams()
  if (options.check === true) params.set("check", "1")
  if (options.fresh === true) params.set("fresh", "1")
  const query = params.toString()
  const response = await fetch(query === "" ? "/admin/version/api" : `/admin/version/api?${query}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
    signal: options.signal,
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const message = data && typeof data.error === "string" ? data.error : ""
    throw new Error(message || `读取版本信息失败（HTTP ${response.status}）`)
  }
  return (await response.json()) as VersionStatus
}
