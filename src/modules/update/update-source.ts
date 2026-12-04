/**
 * 更新源与版本工具。
 *
 * 更新分两条独立的轨：
 * - **应用轨（app）**：整包源码部署，来源是**本项目的 fork**（保留补丁与差异功能），
 *   按 Release tag 比较。
 * - **上游轨（upstream）**：只更新 `dsh-providers-hub` 这个 git 依赖，来源是上游
 *   `iJetLi/dsh-providers-hub` 的 master 分支，按 **commit hash** 比较（不用版本号，
 *   避免被 fork 的显示版本号误导）。
 */
export const DEFAULT_UPDATE_PROXY = "https://gh-proxy.com/"

/** 应用轨（整包）来源：用户自己的 fork，保持与作者仓库一致并按需向上游提 PR。 */
export const APP_REPO_OWNER = "2384418321"
export const APP_REPO_NAME = "codearts2api"
export const GITHUB_REPO_URL = `https://github.com/${APP_REPO_OWNER}/${APP_REPO_NAME}.git`
export const GITHUB_RELEASE_API = `https://api.github.com/repos/${APP_REPO_OWNER}/${APP_REPO_NAME}/releases/latest`

/** 应用轨默认跟随的 fork 分支（部署分支，含补丁与差异功能）。 */
export const APP_BRANCH_DEFAULT = "deploy/trae-member-production"

/** fork 指定分支 HEAD 提交的 API。分支名含斜杠，需整体编码。 */
export function appCommitApi(branch: string): string {
  return `https://api.github.com/repos/${APP_REPO_OWNER}/${APP_REPO_NAME}/commits/${encodeURIComponent(branch)}`
}

/** 上游轨（仅 dsh-providers-hub 依赖）来源。 */
export const UPSTREAM_REPO_URL = "https://github.com/iJetLi/dsh-providers-hub.git"
export const UPSTREAM_COMMIT_API = "https://api.github.com/repos/iJetLi/dsh-providers-hub/commits/master"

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

/**
 * 应用轨是否可更新。
 *
 * 关键修复：**不再直接把显示版本号和 Release 版本号做纯数字比较**。
 * 生产是 fork 分支构建，显示版本形如 `0.1.31-model-rates.1`（数字比上游 Release
 * `0.1.27` 还大），旧逻辑据此判定「已是最新」⇒ 永远不提示更新（用户复现的 bug）。
 *
 * 现在：
 * 1. 若本机记录的 `installedTag` 已等于最新 tag ⇒ 已是最新。
 * 2. 否则按**基线数字**比较：最新 Release 的 `x.y.z` >= 当前基线 `x.y.z` 即视为可更新
 *    （含「当前是带后缀的分支构建 → 可切到正式 Release」的情况）。
 */
export function appUpdateAvailable(
  currentVersion: string,
  installedTag: string | undefined,
  latest: { tag: string; version: string },
): boolean {
  if (installedTag && installedTag === latest.tag) return false
  const cur = parseVersion(currentVersion)
  const lat = parseVersion(latest.version)
  if (!cur || !lat) return String(currentVersion) !== String(latest.version)
  for (let index = 0; index < 3; index += 1) {
    const diff = cur.numbers[index] - lat.numbers[index]
    if (diff !== 0) return diff < 0
  }
  // 基线数字相同：当前不是干净 Release（带分支后缀）⇒ 允许切到同名正式 Release。
  return cur.prerelease !== lat.prerelease ? !lat.prerelease : false
}

/** 从 package.json 的 dependencies 里解析 `dsh-providers-hub` 锁定的 commit hash。 */
export function parsePinnedUpstreamHash(packageText: string): string | undefined {
  try {
    const pkg = JSON.parse(packageText)
    const spec = pkg?.dependencies?.["dsh-providers-hub"]
    if (typeof spec !== "string") return undefined
    const match = /[#]([0-9a-f]{7,40})$/.exec(spec.trim())
    return match ? match[1] : undefined
  } catch {
    return undefined
  }
}

/** 解析 GitHub `commits/master` 返回的最新提交。 */
export function parseUpstreamCommit(value: any) {
  const sha = String(value?.sha ?? "").trim()
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error("上游提交信息无效")
  const rawMessage = String(value?.commit?.message ?? "")
  return {
    sha,
    shortSha: sha.slice(0, 12),
    message: rawMessage.split("\n")[0],
    date: value?.commit?.author?.date ?? value?.commit?.committer?.date ?? undefined,
  }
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
