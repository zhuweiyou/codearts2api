export const DEFAULT_UPDATE_PROXY = "https://gh-proxy.com/"
export const GITHUB_REPO_URL = "https://github.com/zhuweiyou/codearts2api.git"
export const GITHUB_RELEASE_API = "https://api.github.com/repos/zhuweiyou/codearts2api/releases/latest"

export function normalizeProxyUrl(input: unknown): string {
  const raw = String(input ?? "").trim()
  if (raw === "") return DEFAULT_UPDATE_PROXY
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error("代理地址必须是合法的 HTTP(S) URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("代理地址只支持 HTTP(S)")
  if (url.username || url.password) throw new Error("代理地址不能包含用户名或密码")
  if (url.search || url.hash) throw new Error("代理地址不能包含查询参数或片段")
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "")
  return `${url.origin}${path}`
}

export function proxiedUrl(proxy: string, target: string): string {
  const normalized = normalizeProxyUrl(proxy)
  const prefix = normalized.endsWith("/") ? normalized : `${normalized}/`
  return target.startsWith(prefix) ? target : prefix + target
}

export function proxyGithubTarballs(proxy: string, lockfile: string): string {
  return lockfile.replace(
    /\b(tarball:\s*)(https:\/\/(?:codeload\.)?github\.com\/[^\s,}]+)/g,
    (_match, prefix: string, target: string) => `${prefix}${proxiedUrl(proxy, target)}`,
  )
}

export function gitProxyEnv(proxy: string): Record<string, string> {
  const normalized = normalizeProxyUrl(proxy)
  const prefix = normalized.endsWith("/") ? normalized : `${normalized}/`
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${prefix}https://github.com/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: `url.${prefix}https://codeload.github.com/.insteadOf`,
    GIT_CONFIG_VALUE_1: "https://codeload.github.com/",
  }
}

function parseVersion(value: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value ?? "").trim())
  if (!match) return undefined
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] }
}

export function compareVersions(current: string, latest: string): number {
  const left = parseVersion(current)
  const right = parseVersion(latest)
  if (!left || !right) return current === latest ? 0 : 1
  for (let index = 0; index < left.numbers.length; index += 1) {
    const diff = left.numbers[index] - right.numbers[index]
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  if (left.prerelease === right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  return left.prerelease.localeCompare(right.prerelease, undefined, { numeric: true }) < 0 ? -1 : 1
}

export function parseRelease(value: any) {
  if (value?.draft === true) throw new Error("最新 Release 是草稿")
  if (value?.prerelease === true) throw new Error("最新 Release 是预发布版本")
  const tag = String(value?.tag_name ?? "").trim()
  const parsed = parseVersion(tag)
  if (parsed?.prerelease) throw new Error("最新 Release 的版本号不是正式版本")
  const version = parsed?.numbers.join(".")
  if (!version) throw new Error("最新 Release 不是有效的正式版本")
  return {
    tag,
    version,
    name: String(value?.name ?? tag),
    body: String(value?.body ?? ""),
    url: typeof value?.html_url === "string" ? value.html_url : undefined,
    publishedAt: typeof value?.published_at === "string" ? value.published_at : undefined,
  }
}
