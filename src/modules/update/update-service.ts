import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { DatabaseSync } from "node:sqlite"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"
import {
  APP_BRANCH_DEFAULT,
  appCommitApi,
  DEFAULT_UPDATE_PROXY,
  GITHUB_REPO_URL,
  gitProxyEnv,
  normalizeProxyUrl,
  parsePinnedUpstreamHash,
  parseRelease,
  parseUpstreamCommit,
  proxiedUrl,
  proxyGithubTarballs,
  UPSTREAM_COMMIT_API,
  UPSTREAM_REPO_URL,
} from "./update-source.ts"

const execFileAsync = promisify(execFile)

export type UpdatePhase = "idle" | "checking" | "downloading" | "building" | "applying" | "ready" | "success" | "failed"

export interface UpdateState {
  currentVersion: string
  proxy: string
  phase: UpdatePhase
  updateAvailable: boolean
  sourceUpdateSupported: boolean
  latest?: ReturnType<typeof parseRelease>
  /** 应用轨：跟随的 fork 分支名。 */
  appBranch?: string
  /** 应用轨：当前已部署的 commit。 */
  currentAppCommit?: string
  /** 应用轨：fork 分支 HEAD commit。 */
  latestApp?: ReturnType<typeof parseUpstreamCommit>
  /** 应用轨：本机已成功应用过的 Release tag（用于抑制重复提示）。 */
  installedTag?: string
  /** 上游轨：当前锁定的 dsh-providers-hub commit。 */
  currentUpstream?: string
  /** 上游轨：上游 master 最新 commit。 */
  latestUpstream?: ReturnType<typeof parseUpstreamCommit>
  /** 上游轨：是否有可更新的上游提交。 */
  upstreamUpdateAvailable?: boolean
  message?: string
  error?: string
  checkedAt?: string
  updatedAt?: string
}

type UpstreamState = Pick<
  UpdateState,
  | "proxy"
  | "phase"
  | "currentUpstream"
  | "latestUpstream"
  | "upstreamUpdateAvailable"
  | "message"
  | "error"
  | "checkedAt"
  | "updatedAt"
  | "sourceUpdateSupported"
>

type Run = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: "ignore" | "pipe" },
) => Promise<{ stdout: string; stderr: string }>

interface UpdateOptions {
  appRoot: string
  home: string
  currentVersion: string
  hookPath?: string
  sudo?: boolean
  healthUrl?: string
  now?: () => string
  fetchImpl?: typeof fetch
  run?: Run
  /** 上游轨来源（默认 iJetLi/dsh-providers-hub）。 */
  upstreamRepoUrl?: string
  upstreamCommitApi?: string
  /** 应用轨跟随的 fork 分支（默认 deploy/trae-member-production）。 */
  appBranch?: string
}

const defaultRun: Run = async (command, args, options) => {
  const execOptions: ExecFileOptionsWithStringEncoding & { stdio?: "ignore" | "pipe" } = {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio ?? "pipe",
    maxBuffer: 20 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
    windowsHide: true,
  }
  const result = await execFileAsync(command, args, execOptions)
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as Error & { stderr?: string }).stderr?.trim()
    return stderr || error.message
  }
  return String(error)
}

const UPSTREAM_PACKAGE = "dsh-providers-hub"
const UPSTREAM_BUILD_OUTPUTS = ["lib/index.js", "lib/provider-registry.js", "lib/client/jet-hub.js"]

function missingUpstreamOutputs(packageDir: string): string[] {
  return UPSTREAM_BUILD_OUTPUTS.filter((file) => !existsSync(join(packageDir, file)))
}

// pnpm 的 frozen install 可能跳过 git 依赖的 prepare，导致 lib/ 为空；此时在独立副本里
// 重新安装并执行 prepare，再把 lib/ 拷回，避免直接构建时才发现模块缺失。
async function ensureUpstreamBuilt(stagingPath: string, home: string, env: NodeJS.ProcessEnv, run: Run): Promise<void> {
  const packageDir = join(stagingPath, "node_modules", UPSTREAM_PACKAGE)
  const missing = missingUpstreamOutputs(packageDir)
  if (missing.length === 0) return
  if (!existsSync(join(packageDir, "package.json"))) {
    throw new Error(`依赖 ${UPSTREAM_PACKAGE} 未安装，缺少 ${missing.join("、")}`)
  }

  const updatesDir = join(home, "updates")
  await mkdir(updatesDir, { recursive: true })
  const buildRoot = await mkdtemp(join(updatesDir, ".upstream-build-"))
  const sourceDir = join(buildRoot, "source")
  try {
    await cp(packageDir, sourceDir, {
      recursive: true,
      dereference: true,
      filter: (source) => !["node_modules", ".git"].includes(basename(source)),
    })
    await run("pnpm", ["install"], { cwd: sourceDir, env })
    if (missingUpstreamOutputs(sourceDir).length > 0) {
      await run("pnpm", ["run", "prepare"], { cwd: sourceDir, env })
    }
    const stillMissing = missingUpstreamOutputs(sourceDir)
    if (stillMissing.length > 0) {
      throw new Error(`依赖 ${UPSTREAM_PACKAGE} 重建后仍缺少构建产物：${stillMissing.join("、")}`)
    }
    const targetLib = join(packageDir, "lib")
    await rm(targetLib, { recursive: true, force: true })
    await cp(join(sourceDir, "lib"), targetLib, { recursive: true })
  } finally {
    await rm(buildRoot, { recursive: true, force: true }).catch(() => {})
  }

  const afterCopy = missingUpstreamOutputs(packageDir)
  if (afterCopy.length > 0) {
    throw new Error(`依赖 ${UPSTREAM_PACKAGE} 构建产物拷贝失败：${afterCopy.join("、")}`)
  }
}

export function createUpdateService(options: UpdateOptions) {
  const appRoot = resolve(options.appRoot)
  const home = resolve(options.home)
  const configFile = join(home, "update-config.json")
  const stateFile = join(home, "update-state.json")
  const jobFile = join(home, "update-job.json")
  const hookPath = options.hookPath?.trim() || ""
  const sudo = options.sudo !== false
  const healthUrl = options.healthUrl || `http://127.0.0.1:${process.env.PORT || "8080"}/healthz`
  const now = options.now || (() => new Date().toISOString())
  const fetchImpl = options.fetchImpl || fetch
  const run = options.run || defaultRun
  let running = false
  let checking = false
  let savingProxy = false
  const sourceUpdateSupported = ["pnpm-lock.yaml", "web/index.html", "scripts/version.mjs"].every((file) =>
    existsSync(join(appRoot, file)),
  )
  let current: UpdateState = {
    currentVersion: options.currentVersion,
    proxy: DEFAULT_UPDATE_PROXY,
    phase: "idle",
    updateAvailable: false,
    sourceUpdateSupported,
  }

  // ── 上游轨（只更新 dsh-providers-hub 依赖，独立状态文件/入口）──
  const upstreamStateFile = join(home, "update-state-upstream.json")
  const upstreamRepoUrl = options.upstreamRepoUrl || UPSTREAM_REPO_URL
  const upstreamCommitApi = options.upstreamCommitApi || UPSTREAM_COMMIT_API
  let currentUpstream: UpstreamState = {
    proxy: DEFAULT_UPDATE_PROXY,
    phase: "idle",
    upstreamUpdateAvailable: false,
    sourceUpdateSupported,
  }

  // ── 应用轨：跟随 fork 分支 HEAD commit（记录已部署 commit 用于比较）──
  const appBranchDefault = options.appBranch || APP_BRANCH_DEFAULT
  const appInstalledFile = join(home, "update-app-installed.json")
  async function readInstalledAppCommit(): Promise<string | undefined> {
    const saved = await readJson(appInstalledFile)
    return typeof saved?.commit === "string" ? saved.commit : undefined
  }
  async function writeInstalledAppCommit(commit: string) {
    await mkdir(home, { recursive: true })
    await writeJsonAtomic(appInstalledFile, { commit, at: now() })
  }

  const taskLockFile = join(home, "update-task-lock.sqlite")
  const busyPhases: UpdatePhase[] = ["checking", "downloading", "building", "applying"]

  function pidAlive(pid: unknown) {
    if (!Number.isInteger(pid) || Number(pid) <= 0) return false
    try {
      process.kill(Number(pid), 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM"
    }
  }

  async function withTaskLock<T>(operation: (db: DatabaseSync) => T): Promise<T> {
    await mkdir(home, { recursive: true })
    const db = new DatabaseSync(taskLockFile)
    try {
      db.exec("PRAGMA busy_timeout = 5000")
      db.exec(
        "CREATE TABLE IF NOT EXISTS update_task_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL)",
      )
      return operation(db)
    } finally {
      db.close()
      await chmod(taskLockFile, 0o600).catch(() => {})
    }
  }

  function rollbackTaskLock(db: DatabaseSync) {
    try {
      db.exec("ROLLBACK")
    } catch {}
  }

  async function taskLockActive() {
    return withTaskLock((db) => {
      db.exec("BEGIN IMMEDIATE")
      try {
        const lock = db.prepare("SELECT pid FROM update_task_lock WHERE id = 1").get() as { pid: number } | undefined
        const active = Boolean(lock && pidAlive(lock.pid))
        if (!active) db.prepare("DELETE FROM update_task_lock WHERE id = 1").run()
        db.exec("COMMIT")
        return active
      } catch (error) {
        rollbackTaskLock(db)
        throw error
      }
    })
  }

  async function acquireTaskLock() {
    return withTaskLock((db) => {
      db.exec("BEGIN IMMEDIATE")
      let token = ""
      let busy = false
      try {
        const lock = db.prepare("SELECT pid FROM update_task_lock WHERE id = 1").get() as { pid: number } | undefined
        busy = Boolean(lock && pidAlive(lock.pid))
        if (!busy) {
          token = randomUUID()
          db.prepare("INSERT OR REPLACE INTO update_task_lock (id, pid, token, created_at) VALUES (1, ?, ?, ?)").run(
            process.pid,
            token,
            now(),
          )
        }
        db.exec("COMMIT")
      } catch (error) {
        rollbackTaskLock(db)
        throw error
      }
      if (busy) throw new Error("已有更新任务正在进行")
      return token
    })
  }

  async function releaseTaskLock(token: string) {
    if (!token) return
    await withTaskLock((db) => {
      db.exec("BEGIN IMMEDIATE")
      try {
        db.prepare("DELETE FROM update_task_lock WHERE id = 1 AND token = ?").run(token)
        db.exec("COMMIT")
      } catch (error) {
        rollbackTaskLock(db)
        throw error
      }
    })
  }

  async function recoverInterrupted(ignoreOwnLock = false) {
    if (running && !ignoreOwnLock) return
    if (!ignoreOwnLock && (await taskLockActive())) return
    const persisted = await readJson(stateFile)
    if (!persisted || !busyPhases.includes(persisted.phase)) return
    current = {
      ...current,
      ...persisted,
      currentVersion: options.currentVersion,
      phase: "failed",
      error: "上次更新中断，请重新检查更新",
      message: "上次更新中断",
      updatedAt: now(),
    }
    await writeJsonAtomic(stateFile, current)
  }

  async function loadConfig(): Promise<{ proxy: string; branch: string }> {
    const saved = await readJson(configFile)
    let proxy = DEFAULT_UPDATE_PROXY
    try {
      proxy = normalizeProxyUrl(saved?.proxy)
    } catch {
      proxy = DEFAULT_UPDATE_PROXY
    }
    const branch = typeof saved?.branch === "string" && saved.branch.trim() ? saved.branch.trim() : appBranchDefault
    return { proxy, branch }
  }

  async function persist() {
    current.proxy = (await loadConfig()).proxy
    await mkdir(home, { recursive: true })
    await writeJsonAtomic(stateFile, current)
    return { ...current }
  }

  async function status(): Promise<UpdateState> {
    await recoverInterrupted()
    const persisted = await readJson(stateFile)
    if (persisted && !running) current = { ...current, ...persisted, currentVersion: options.currentVersion }
    const config = await loadConfig()
    current.proxy = config.proxy
    current.appBranch = config.branch
    current.currentAppCommit = await readInstalledAppCommit()
    current.sourceUpdateSupported = sourceUpdateSupported
    return { ...current }
  }

  async function checkRelease(): Promise<UpdateState> {
    const config = await loadConfig()
    current = {
      ...(await status()),
      currentVersion: options.currentVersion,
      proxy: config.proxy,
      appBranch: config.branch,
      phase: "checking",
      error: undefined,
      message: undefined,
    }
    await persist()
    try {
      const installed = await readInstalledAppCommit()
      // 应用轨：跟随 fork 分支 HEAD commit（不再依赖 GitHub Release）。
      const response = await fetchImpl(proxiedUrl(config.proxy, appCommitApi(config.branch)), {
        headers: { accept: "application/vnd.github+json", "user-agent": "codearts2api-app-check" },
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) throw new Error(`fork 分支「${config.branch}」提交请求失败（HTTP ${response.status}）`)
      const latestApp = parseUpstreamCommit(await response.json())
      const updateAvailable = !installed || installed !== latestApp.sha
      current = {
        ...current,
        phase: "idle",
        latestApp,
        appBranch: config.branch,
        currentAppCommit: installed,
        updateAvailable,
        checkedAt: now(),
        message: updateAvailable
          ? `fork 分支有新提交 ${latestApp.shortSha}`
          : `已是最新（${latestApp.shortSha}）`,
      }
    } catch (error) {
      current = {
        ...current,
        phase: "failed",
        updateAvailable: false,
        error: errorText(error),
        message: "检查更新失败",
        checkedAt: now(),
      }
    }
    return persist()
  }

  async function check(): Promise<UpdateState> {
    if (running || checking || savingProxy) throw new Error("已有更新任务正在进行")
    if (await taskLockActive()) throw new Error("已有更新任务正在进行")
    checking = true
    try {
      await status()
      return await checkRelease()
    } finally {
      checking = false
    }
  }

  async function apply(): Promise<UpdateState> {
    if (running || checking || savingProxy) throw new Error("已有更新任务正在进行")
    running = true
    let taskToken = ""
    let stagingPath = ""
    try {
      taskToken = await acquireTaskLock()
      await recoverInterrupted(true)
      await status()
      if (current.phase === "applying") throw new Error("已有更新任务正在进行")
      if (!current.latestApp) await checkRelease()
      const latestApp = current.latestApp
      if (!latestApp || !current.updateAvailable) throw new Error("fork 分支没有可用的新提交")
      if (!sourceUpdateSupported)
        throw new Error("当前是容器镜像或缺少源码构建文件，不支持在线更新；请拉取新镜像后手动升级")

      const config = await loadConfig()
      const stamp = now().replace(/[:.]/g, "-")
      stagingPath = join(home, "updates", `app-${latestApp.shortSha}-${stamp}`)
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...gitProxyEnv(config.proxy),
        CODEARTS2API_VERSION: options.currentVersion,
        PNPM_CONFIG_MINIMUM_RELEASE_AGE: "0",
      }
      current = {
        ...current,
        proxy: config.proxy,
        appBranch: config.branch,
        phase: "downloading",
        error: undefined,
        message: `正在下载 fork 分支 ${config.branch}@${latestApp.shortSha}`,
        updatedAt: now(),
      }
      await persist()
      await rm(stagingPath, { recursive: true, force: true })
      await mkdir(join(home, "updates"), { recursive: true })
      await run(
        "git",
        ["clone", "--depth", "1", "--branch", config.branch, proxiedUrl(config.proxy, GITHUB_REPO_URL), stagingPath],
        { env },
      )
      const headRes = await run("git", ["-C", stagingPath, "rev-parse", "HEAD"], { env })
      const headSha = headRes.stdout.trim()

      current.phase = "building"
      current.message = "正在安装依赖并构建新版本"
      await persist()
      const lockfilePath = join(stagingPath, "pnpm-lock.yaml")
      await writeFile(lockfilePath, proxyGithubTarballs(config.proxy, await readFile(lockfilePath, "utf8")))
      await run("pnpm", ["install", "--frozen-lockfile"], { cwd: stagingPath, env })
      await ensureUpstreamBuilt(stagingPath, home, env, run)
      await run("pnpm", ["run", "build"], { cwd: stagingPath, env })

      const job = {
        tag: options.currentVersion,
        version: options.currentVersion,
        previousVersion: options.currentVersion,
        appRoot,
        home,
        stagingPath,
        healthUrl,
        taskToken,
        createdAt: now(),
      }
      await writeJsonAtomic(jobFile, job)

      if (!hookPath) {
        current.phase = "ready"
        current.message = `新版本已在 ${stagingPath} 构建完成，请手动切换并重启服务`
        return await persist()
      }

      current.phase = "applying"
      current.message = "构建完成，正在切换版本并重启服务"
      await persist()
      const hookArgs = sudo ? ["-n", hookPath] : [hookPath]
      await run(sudo ? "sudo" : hookPath, hookArgs, {
        cwd: appRoot,
        env: { ...env, CODEARTS2API_UPDATE_JOB: jobFile },
        stdio: "ignore",
      })
      const appliedSha = headSha || latestApp.sha
      await writeInstalledAppCommit(appliedSha)
      current = {
        ...current,
        phase: "success",
        currentVersion: options.currentVersion,
        updateAvailable: false,
        currentAppCommit: appliedSha,
        error: undefined,
        message: `已更新到分支 ${config.branch}@${appliedSha.slice(0, 12)}`,
        updatedAt: now(),
      }
      return await persist()
    } catch (error) {
      if (stagingPath) await rm(stagingPath, { recursive: true, force: true }).catch(() => {})
      if (error instanceof Error && error.message.includes("正在进行")) throw error
      current = {
        ...current,
        phase: "failed",
        error: errorText(error),
        message: "更新失败，可修复后重试",
        updatedAt: now(),
      }
      return await persist()
    } finally {
      running = false
      await releaseTaskLock(taskToken)
    }
  }

  // ── 上游轨实现（只更新 dsh-providers-hub，独立状态与入口）──
  async function readPinnedUpstreamHash(): Promise<string | undefined> {
    try {
      return parsePinnedUpstreamHash(await readFile(join(appRoot, "package.json"), "utf8"))
    } catch {
      return undefined
    }
  }

  async function persistUpstream() {
    currentUpstream.proxy = (await loadConfig()).proxy
    await mkdir(home, { recursive: true })
    await writeJsonAtomic(upstreamStateFile, currentUpstream)
    return { ...currentUpstream, currentVersion: options.currentVersion, updateAvailable: false } as UpdateState
  }

  async function recoverUpstreamInterrupted(ignoreOwnLock = false) {
    if (running && !ignoreOwnLock) return
    if (!ignoreOwnLock && (await taskLockActive())) return
    const persisted = await readJson(upstreamStateFile)
    if (!persisted || !busyPhases.includes(persisted.phase)) return
    currentUpstream = {
      ...currentUpstream,
      ...persisted,
      phase: "failed",
      error: "上次上游更新中断，请重新检查",
      message: "上次上游更新中断",
      updatedAt: now(),
    }
    await writeJsonAtomic(upstreamStateFile, currentUpstream)
  }

  async function statusUpstream(): Promise<UpdateState> {
    await recoverUpstreamInterrupted()
    const persisted = await readJson(upstreamStateFile)
    if (persisted && !running) currentUpstream = { ...currentUpstream, ...persisted }
    currentUpstream.proxy = (await loadConfig()).proxy
    currentUpstream.sourceUpdateSupported = sourceUpdateSupported
    const pinned = await readPinnedUpstreamHash()
    if (pinned) currentUpstream.currentUpstream = pinned
    return { ...currentUpstream, currentVersion: options.currentVersion, updateAvailable: false } as UpdateState
  }

  async function checkUpstream(): Promise<UpdateState> {
    if (running || checking || savingProxy) throw new Error("已有更新任务正在进行")
    if (await taskLockActive()) throw new Error("已有更新任务正在进行")
    checking = true
    try {
      await statusUpstream()
      const config = await loadConfig()
      currentUpstream = { ...currentUpstream, phase: "checking", proxy: config.proxy, error: undefined, message: undefined }
      await persistUpstream()
      try {
        const pinned = await readPinnedUpstreamHash()
        const response = await fetchImpl(proxiedUrl(config.proxy, upstreamCommitApi), {
          headers: { accept: "application/vnd.github+json", "user-agent": "codearts2api-upstream-check" },
          signal: AbortSignal.timeout(30_000),
        })
        if (!response.ok) throw new Error(`上游提交请求失败（HTTP ${response.status}）`)
        const latestUpstream = parseUpstreamCommit(await response.json())
        const available = Boolean(pinned) && pinned !== latestUpstream.sha
        currentUpstream = {
          ...currentUpstream,
          phase: "idle",
          currentUpstream: pinned,
          latestUpstream,
          upstreamUpdateAvailable: available,
          checkedAt: now(),
          message: available ? `上游有新提交 ${latestUpstream.shortSha}` : `上游已是最新 ${latestUpstream.shortSha}`,
        }
      } catch (error) {
        currentUpstream = {
          ...currentUpstream,
          phase: "failed",
          upstreamUpdateAvailable: false,
          error: errorText(error),
          message: "检查上游更新失败",
          checkedAt: now(),
        }
      }
      return await persistUpstream()
    } finally {
      checking = false
    }
  }

  async function applyUpstream(): Promise<UpdateState> {
    if (running || checking || savingProxy) throw new Error("已有更新任务正在进行")
    running = true
    let taskToken = ""
    let stagingPath = ""
    let buildDir = ""
    try {
      taskToken = await acquireTaskLock()
      await recoverUpstreamInterrupted(true)
      await statusUpstream()
      if (currentUpstream.phase === "applying") throw new Error("已有更新任务正在进行")
      if (!currentUpstream.latestUpstream) await checkUpstream()
      const latestUpstream = currentUpstream.latestUpstream
      if (!latestUpstream) throw new Error("请先检查上游更新")
      if (!currentUpstream.upstreamUpdateAvailable) throw new Error("上游已是最新，无需更新")
      if (!sourceUpdateSupported) throw new Error("当前是容器镜像或缺少源码构建文件，不支持在线更新")

      const config = await loadConfig()
      const stamp = now().replace(/[:.]/g, "-")
      const appParent = dirname(appRoot)
      const appBase = basename(appRoot)
      // ⚠️ 必须在 appRoot **之外**构建：home/updates 位于 appRoot/data 之内，
      // 直接 cp(appRoot, home/updates/...) 会触发 "cannot copy to a subdirectory of self" EINVAL。
      // 先在 appRoot 同级临时目录构建，成功后 rename 进 home/updates 交给 Hook（同分区，原子）。
      buildDir = join(appParent, `.${appBase}.upstream-build-${stamp}`)
      stagingPath = join(home, "updates", `upstream-${latestUpstream.shortSha}-${stamp}`)
      const env = {
        ...process.env,
        ...gitProxyEnv(config.proxy),
        CODEARTS2API_VERSION: options.currentVersion,
        PNPM_CONFIG_MINIMUM_RELEASE_AGE: "0",
      }
      currentUpstream = {
        ...currentUpstream,
        proxy: config.proxy,
        phase: "downloading",
        error: undefined,
        message: `正在准备上游提交 ${latestUpstream.shortSha}`,
        updatedAt: now(),
      }
      await persistUpstream()

      await rm(buildDir, { recursive: true, force: true })
      await mkdir(buildDir, { recursive: true })
      // 复制当前应用源码（排除可重建与数据目录），在副本里只升级上游依赖后整体重建。
      const exclude = new Set(["node_modules", "dist", "dist-server", ".git", "data", "updates"])
      await cp(appRoot, buildDir, {
        recursive: true,
        force: true,
        filter: (source) => {
          const rel = source.slice(appRoot.length).replace(/^[\\/]+/, "")
          const top = rel === "" ? "" : rel.split(/[\\/]/)[0]
          if (top && exclude.has(top)) return false
          if (/\.update-(backup|next|failed|sealed)/.test(basename(source))) return false
          return true
        },
      })

      currentUpstream.phase = "building"
      currentUpstream.message = "正在安装依赖并重建上游产物"
      await persistUpstream()
      const repoSlug = upstreamRepoUrl.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "")
      // pnpm 只放行 allowBuilds 里精确到 commit 的 codeload URL；换新上游前必须同步改写，
      // 否则 pnpm add 会以 ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED 拒绝执行上游的 prepare。
      const workspaceYaml = join(buildDir, "pnpm-workspace.yaml")
      if (existsSync(workspaceYaml)) {
        const text = await readFile(workspaceYaml, "utf8")
        const updated = text.replace(/(iJetLi\/dsh-providers-hub\/tar\.gz\/)[0-9a-f]{7,40}/g, `$1${latestUpstream.sha}`)
        if (updated !== text) await writeFile(workspaceYaml, updated)
      }
      const dep = `dsh-providers-hub@github:${repoSlug}#${latestUpstream.sha}`
      await run("pnpm", ["add", dep], { cwd: buildDir, env })
      const lockfilePath = join(buildDir, "pnpm-lock.yaml")
      if (existsSync(lockfilePath)) {
        await writeFile(lockfilePath, proxyGithubTarballs(config.proxy, await readFile(lockfilePath, "utf8")))
      }
      // 与整包应用轨一致：frozen/add 安装可能跳过上游 git 依赖的 prepare，导致 lib/ 为空而补丁失败。
      await ensureUpstreamBuilt(buildDir, home, env, run)
      await run("pnpm", ["run", "build"], { cwd: buildDir, env })

      // 构建成功后再搬进 home/updates（Hook 要求 staging 是 updates 的直接子目录且同分区）。
      await mkdir(join(home, "updates"), { recursive: true })
      await rm(stagingPath, { recursive: true, force: true })
      await rename(buildDir, stagingPath)
      buildDir = ""

      const job = {
        tag: options.currentVersion,
        version: options.currentVersion,
        previousVersion: options.currentVersion,
        appRoot,
        home,
        stagingPath,
        healthUrl,
        taskToken,
        createdAt: now(),
      }
      await writeJsonAtomic(jobFile, job)

      if (!hookPath) {
        currentUpstream.phase = "ready"
        currentUpstream.message = `上游 ${latestUpstream.shortSha} 已在 ${stagingPath} 构建完成，请手动切换`
        return await persistUpstream()
      }

      currentUpstream.phase = "applying"
      currentUpstream.message = "构建完成，正在切换版本并重启服务"
      await persistUpstream()
      const hookArgs = sudo ? ["-n", hookPath] : [hookPath]
      await run(sudo ? "sudo" : hookPath, hookArgs, {
        cwd: appRoot,
        env: { ...env, CODEARTS2API_UPDATE_JOB: jobFile },
        stdio: "ignore",
      })
      currentUpstream = {
        ...currentUpstream,
        phase: "success",
        currentUpstream: latestUpstream.sha,
        upstreamUpdateAvailable: false,
        error: undefined,
        message: `已更新上游到 ${latestUpstream.shortSha}`,
        updatedAt: now(),
      }
      return await persistUpstream()
    } catch (error) {
      if (stagingPath) await rm(stagingPath, { recursive: true, force: true }).catch(() => {})
      if (buildDir) await rm(buildDir, { recursive: true, force: true }).catch(() => {})
      if (error instanceof Error && error.message.includes("正在进行")) throw error
      currentUpstream = {
        ...currentUpstream,
        phase: "failed",
        error: errorText(error),
        message: "上游更新失败，可修复后重试",
        updatedAt: now(),
      }
      return await persistUpstream()
    } finally {
      running = false
      await releaseTaskLock(taskToken)
    }
  }

  return {
    check,
    status,
    apply,
    statusUpstream,
    checkUpstream,
    applyUpstream,
    async saveBranch(value: string) {
      if (running || checking || savingProxy) throw new Error("已有更新任务正在进行")
      savingProxy = true
      try {
        if (await taskLockActive()) throw new Error("已有更新任务正在进行")
        const branch = String(value ?? "").trim()
        if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch)) throw new Error("分支名不合法")
        const saved = (await readJson(configFile)) || {}
        await mkdir(home, { recursive: true })
        await writeJsonAtomic(configFile, { ...saved, branch })
        return await status()
      } finally {
        savingProxy = false
      }
    },
    async saveProxy(value: string) {
      if (running || checking || savingProxy) throw new Error("已有更新任务正在进行")
      savingProxy = true
      try {
        if (await taskLockActive()) throw new Error("已有更新任务正在进行")
        const proxy = normalizeProxyUrl(value)
        const saved = (await readJson(configFile)) || {}
        await mkdir(home, { recursive: true })
        await writeJsonAtomic(configFile, { ...saved, proxy })
        current.proxy = proxy
        return await status()
      } finally {
        savingProxy = false
      }
    },
  }
}
