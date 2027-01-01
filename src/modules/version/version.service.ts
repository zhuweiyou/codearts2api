import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { fetchViaProxy, maskProxyUrl, parseProxyUrl } from "../raccoon-proxy/proxy-transport.ts"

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

export interface ResolveCurrentVersionOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  execGit?: (args: string[]) => string | null
}

export interface VersionServiceOptions {
  home?: string
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
  releaseUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
  cwd?: string
  env?: Record<string, string | undefined>
}

export interface ProxyDecision {
  proxyUrl: string | null
  forcedDirect: boolean
}

const DEFAULT_RELEASE_URL = "https://api.github.com/repos/zhuweiyou/codearts2api/releases/latest"
const UPSTREAM_PACKAGE_NAME = "dsh-providers-hub"
const SUCCESS_TTL_MS = 30 * 60 * 1000
const ERROR_TTL_MS = 2 * 60 * 1000
const GIT_TIMEOUT_MS = 1500
const REQUEST_TIMEOUT_MS = 10_000
const NOTES_LIMIT = 16_000
const RELEASE_VERSION_PATTERN = /^v?\d+\.\d+\.\d+$/
const STRICT_RELEASE_PATTERN = /^\d+\.\d+\.\d+$/
const HEX_PATTERN = /^[0-9a-fA-F]{7,64}$/
const PROXY_ENV_KEYS = ["C2A_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]
const NO_PROXY_ENV_KEYS = ["NO_PROXY", "no_proxy"]

function stripLeadingV(value: string): string {
  return value.startsWith("v") ? value.slice(1) : value
}

function readJsonFile(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function defaultExecGit(args: string[], cwd: string): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const text = String(out ?? "").trim()
    return text === "" ? null : text
  } catch {
    return null
  }
}

function shortCommitOf(commit: string | null): string | null {
  if (commit === null) return null
  return HEX_PATTERN.test(commit) ? commit.slice(0, 7) : null
}

export function compareReleaseVersions(a: string, b: string): -1 | 0 | 1 | null {
  if (typeof a !== "string" || typeof b !== "string") return null
  const matchA = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(a.trim())
  const matchB = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(b.trim())
  if (!matchA || !matchB) return null
  for (let index = 1; index <= 3; index += 1) {
    const left = Number.parseInt(matchA[index], 10)
    const right = Number.parseInt(matchB[index], 10)
    if (!Number.isFinite(left) || !Number.isFinite(right)) return null
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

export function resolveCurrentVersion(options: ResolveCurrentVersionOptions = {}): VersionCurrentInfo {
  const cwd = options.cwd ?? process.cwd()
  const env = options.env ?? process.env
  const execGit = options.execGit ?? ((args: string[]) => defaultExecGit(args, cwd))

  const envRevision = typeof env.CODEARTS2API_REVISION === "string" ? env.CODEARTS2API_REVISION.trim() : ""
  const gitRevision = envRevision !== "" ? envRevision : execGit(["rev-parse", "HEAD"])
  const revision = gitRevision !== null && HEX_PATTERN.test(gitRevision) ? gitRevision : null
  const shortRevision = shortCommitOf(revision)

  const rootPkg = readJsonFile(join(cwd, "package.json"))
  const upstreamPkg = readJsonFile(join(cwd, "node_modules", UPSTREAM_PACKAGE_NAME, "package.json"))

  const upstreamDependency =
    typeof rootPkg?.dependencies?.[UPSTREAM_PACKAGE_NAME] === "string"
      ? rootPkg.dependencies[UPSTREAM_PACKAGE_NAME]
      : ""
  const commitMatch = /#([0-9a-fA-F]{7,64})\s*$/.exec(upstreamDependency)
  const upstreamCommit = commitMatch ? commitMatch[1] : null
  const upstreamVersion =
    typeof upstreamPkg?.version === "string" && upstreamPkg.version.trim() !== "" ? upstreamPkg.version.trim() : null

  const upstream: VersionUpstreamInfo = {
    packageName: UPSTREAM_PACKAGE_NAME,
    version: upstreamVersion,
    commit: upstreamCommit,
    shortCommit: shortCommitOf(upstreamCommit),
  }

  const envVersion = typeof env.CODEARTS2API_VERSION === "string" ? env.CODEARTS2API_VERSION.trim() : ""
  const pkgVersion = typeof rootPkg?.version === "string" ? rootPkg.version.trim() : ""

  let version = ""
  if (envVersion !== "") {
    version = stripLeadingV(envVersion)
  } else if (pkgVersion !== "" && pkgVersion !== "0.0.0") {
    version = stripLeadingV(pkgVersion)
  } else {
    const tag = execGit(["describe", "--tags", "--exact-match", "HEAD"])
    if (tag !== null && RELEASE_VERSION_PATTERN.test(tag.trim())) {
      version = stripLeadingV(tag.trim())
    } else if (shortRevision !== null) {
      version = `0.0.0-dev.${shortRevision}`
    } else {
      version = "0.0.0-dev"
    }
  }

  const isRelease = STRICT_RELEASE_PATTERN.test(version)
  const displayVersion = isRelease ? `v${version}` : shortRevision !== null ? `dev (${shortRevision})` : "dev"

  return {
    version,
    displayVersion,
    isRelease,
    revision,
    shortRevision,
    upstream,
  }
}

function readNetworkPanel(home: string | undefined): { global: string; noProxy: string[] } | null {
  if (!home) return null
  const state = readJsonFile(join(home, "jet-hub", "state.json"))
  const panel = state?.networkPanel
  if (!panel || typeof panel !== "object" || Array.isArray(panel)) return null
  const global = typeof panel.global === "string" ? panel.global.trim() : ""
  const noProxy = Array.isArray(panel.noProxy) ? panel.noProxy.filter((item: any) => typeof item === "string") : []
  return { global, noProxy }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "")
  } catch {
    return ""
  }
}

function matchesNoProxy(host: string, rules: string[]): boolean {
  if (host === "") return false
  for (const raw of rules) {
    const rule = raw.trim().toLowerCase()
    if (rule === "") continue
    if (rule === "*") return true
    if (rule.startsWith(".")) {
      if (host === rule.slice(1) || host.endsWith(rule)) return true
      continue
    }
    if (host === rule || host.endsWith(`.${rule}`)) return true
  }
  return false
}

function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const direct = env[key]
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim()
  const lower = key.toLowerCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() !== lower) continue
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function noProxyRulesFromEnv(env: Record<string, string | undefined>): string[] {
  const rules: string[] = []
  for (const key of NO_PROXY_ENV_KEYS) {
    const value = envValue(env, key)
    if (value === undefined) continue
    for (const item of value.split(/[,\s]+/)) {
      const trimmed = item.trim()
      if (trimmed !== "") rules.push(trimmed)
    }
  }
  return rules
}

export function resolveProxyDecision(
  home: string | undefined,
  env: Record<string, string | undefined>,
  targetHost: string,
): ProxyDecision {
  const panel = readNetworkPanel(home)
  if (panel !== null && panel.global !== "") {
    const lowered = panel.global.toLowerCase()
    if (lowered === "direct") return { proxyUrl: null, forcedDirect: true }
    if (lowered !== "inherit") {
      if (matchesNoProxy(targetHost, panel.noProxy)) return { proxyUrl: null, forcedDirect: false }
      return { proxyUrl: panel.global, forcedDirect: false }
    }
  }

  if (matchesNoProxy(targetHost, noProxyRulesFromEnv(env))) return { proxyUrl: null, forcedDirect: false }

  for (const key of PROXY_ENV_KEYS) {
    const value = envValue(env, key)
    if (value === undefined) continue
    return { proxyUrl: value, forcedDirect: false }
  }
  return { proxyUrl: null, forcedDirect: false }
}

export function maskProxyText(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = String(text ?? "")
  for (const key of PROXY_ENV_KEYS) {
    const value = envValue(env, key)
    if (value === undefined) continue
    out = out.split(value).join(maskProxyUrl(value))
  }
  return out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]*)@/g, "$1$2:***@")
}

function isSafeGithubUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "https:" && parsed.hostname === "github.com"
  } catch {
    return false
  }
}

function readRelease(payload: any): VersionReleaseInfo | null {
  if (payload?.draft === true || payload?.prerelease === true) return null
  const tagName = typeof payload?.tag_name === "string" ? payload.tag_name.trim() : ""
  if (!RELEASE_VERSION_PATTERN.test(tagName)) return null
  const version = stripLeadingV(tagName)
  const name = typeof payload?.name === "string" && payload.name.trim() !== "" ? payload.name : tagName
  const publishedAt = typeof payload?.published_at === "string" ? payload.published_at : ""
  const rawHtmlUrl = typeof payload?.html_url === "string" ? payload.html_url.trim() : ""
  const htmlUrl = isSafeGithubUrl(rawHtmlUrl) ? rawHtmlUrl : ""
  const rawBody = payload?.body
  const notes = typeof rawBody === "string" ? rawBody : rawBody === undefined || rawBody === null ? "" : String(rawBody)
  return {
    tagName,
    version,
    name,
    publishedAt,
    htmlUrl,
    notes: notes.length > NOTES_LIMIT ? notes.slice(0, NOTES_LIMIT) : notes,
  }
}

export function createVersionService(options: VersionServiceOptions = {}) {
  const home = options.home
  const logger = options.logger
  const releaseUrl = options.releaseUrl ?? DEFAULT_RELEASE_URL
  const now = options.now ?? (() => Date.now())
  const env = options.env ?? process.env
  const injectedFetch = options.fetchImpl

  let cachedLatest: VersionReleaseInfo | null = null
  let cachedCheckedAt: string | null = null
  let cachedStatus: "idle" | "ok" | "error" = "idle"
  let cachedError: string | null = null
  let cacheExpiresAt = 0
  let inFlight: Promise<void> | null = null
  let cachedCurrent: { key: string; value: VersionCurrentInfo } | null = null

  async function requestRelease(): Promise<VersionReleaseInfo | null> {
    const targetHost = hostOf(releaseUrl)
    const decision = resolveProxyDecision(home, env, targetHost)
    const headers = {
      accept: "application/vnd.github+json",
      "user-agent": "codearts2api",
    }

    let response: Response
    if (decision.proxyUrl !== null && injectedFetch === undefined) {
      let parsed
      try {
        parsed = parseProxyUrl(decision.proxyUrl)
      } catch (error: any) {
        throw new Error(`代理地址无效：${maskProxyUrl(decision.proxyUrl)}（${error?.message ?? "无法解析"}）`)
      }
      response = await fetchViaProxy(releaseUrl, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }, parsed, {
        connectTimeoutMs: REQUEST_TIMEOUT_MS,
        responseHeaderTimeoutMs: REQUEST_TIMEOUT_MS,
        readIdleTimeoutMs: REQUEST_TIMEOUT_MS,
      })
    } else {
      const doFetch = injectedFetch ?? fetch
      response = await doFetch(releaseUrl, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    }

    if (response.status === 403 || response.status === 429) {
      throw new Error(`GitHub 接口限流或拒绝访问（HTTP ${response.status}），请稍后再试`)
    }
    if (!response.ok) {
      throw new Error(`GitHub 接口返回 HTTP ${response.status}`)
    }

    let payload: any
    try {
      payload = await response.json()
    } catch {
      throw new Error("GitHub 接口返回的不是合法 JSON")
    }
    return readRelease(payload)
  }

  async function loadRelease(fresh: boolean): Promise<void> {
    if (!fresh && cachedCheckedAt !== null && now() < cacheExpiresAt) return
    if (inFlight !== null) {
      await inFlight
      return
    }
    let token: Promise<void> | null = null
    const promise = (async () => {
      try {
        const release = await requestRelease()
        cachedLatest = release
        cachedStatus = "ok"
        cachedError = null
        cachedCheckedAt = new Date(now()).toISOString()
        cacheExpiresAt = now() + SUCCESS_TTL_MS
      } catch (error: any) {
        cachedStatus = "error"
        cachedError = maskProxyText(String(error?.message ?? error ?? "检查失败"), env)
        cachedCheckedAt = new Date(now()).toISOString()
        cacheExpiresAt = now() + ERROR_TTL_MS
        logger?.warn?.(`[version] 检查 GitHub Release 失败：${cachedError}`)
      } finally {
        if (inFlight === token) inFlight = null
      }
    })()
    token = promise
    inFlight = promise
    await promise
  }

  function getCurrentVersion(): VersionCurrentInfo {
    const key = `${String(env.CODEARTS2API_VERSION ?? "")}|${String(env.CODEARTS2API_REVISION ?? "")}`
    if (cachedCurrent !== null && cachedCurrent.key === key) return cachedCurrent.value
    const value = resolveCurrentVersion({ cwd: options.cwd, env })
    cachedCurrent = { key, value }
    return value
  }

  async function getStatus(params: { check?: boolean; fresh?: boolean } = {}): Promise<VersionStatus> {
    const check = params.check === true
    const fresh = params.fresh === true
    const current = getCurrentVersion()
    if (check) await loadRelease(fresh)

    const latest = cachedLatest
    const hasUpdate =
      current.isRelease && latest !== null && compareReleaseVersions(latest.version, current.version) === 1

    return {
      current,
      latest,
      hasUpdate,
      checkedAt: cachedCheckedAt,
      checkStatus: cachedStatus,
      checkError: cachedError,
    }
  }

  return { getCurrentVersion, getStatus }
}

export type VersionService = ReturnType<typeof createVersionService>
