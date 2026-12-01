import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { promisify } from "node:util"
import { DatabaseSync } from "node:sqlite"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"
import {
  compareVersions,
  DEFAULT_UPDATE_PROXY,
  GITHUB_RELEASE_API,
  GITHUB_REPO_URL,
  gitProxyEnv,
  normalizeProxyUrl,
  parseRelease,
  proxiedUrl,
  proxyGithubTarballs,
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
  message?: string
  error?: string
  checkedAt?: string
  updatedAt?: string
}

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

  async function loadConfig(): Promise<{ proxy: string }> {
    const saved = await readJson(configFile)
    try {
      return { proxy: normalizeProxyUrl(saved?.proxy) }
    } catch {
      return { proxy: DEFAULT_UPDATE_PROXY }
    }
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
    current.proxy = (await loadConfig()).proxy
    current.sourceUpdateSupported = sourceUpdateSupported
    return { ...current }
  }

  async function checkRelease(): Promise<UpdateState> {
    const config = await loadConfig()
    current = {
      ...(await status()),
      currentVersion: options.currentVersion,
      proxy: config.proxy,
      phase: "checking",
      error: undefined,
      message: undefined,
    }
    await persist()
    try {
      const response = await fetchImpl(proxiedUrl(config.proxy, GITHUB_RELEASE_API), {
        headers: { accept: "application/vnd.github+json", "user-agent": "codearts2api-update-check" },
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) throw new Error(`GitHub Release 请求失败（HTTP ${response.status}）`)
      const latest = parseRelease(await response.json())
      const updateAvailable = compareVersions(options.currentVersion, latest.version) < 0
      current = {
        ...current,
        phase: "idle",
        latest,
        updateAvailable,
        checkedAt: now(),
        message: updateAvailable ? `发现新版本 ${latest.version}` : `当前已是最新版本 ${options.currentVersion}`,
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
      if (!current.latest) await checkRelease()
      if (!current.latest || !current.updateAvailable) throw new Error("当前没有可用的新版本")
      if (!sourceUpdateSupported)
        throw new Error("当前是容器镜像或缺少源码构建文件，不支持在线更新；请拉取新镜像后手动升级")

      const latest = current.latest
      const config = await loadConfig()
      const stamp = now().replace(/[:.]/g, "-")
      stagingPath = join(home, "updates", `${latest.tag}-${stamp}`)
      const env = {
        ...process.env,
        ...gitProxyEnv(config.proxy),
        CODEARTS2API_VERSION: latest.version,
        PNPM_CONFIG_MINIMUM_RELEASE_AGE: "0",
      }
      current = {
        ...current,
        proxy: config.proxy,
        phase: "downloading",
        error: undefined,
        message: `正在下载 ${latest.tag}`,
        updatedAt: now(),
      }
      await persist()
      await rm(stagingPath, { recursive: true, force: true })
      await mkdir(join(home, "updates"), { recursive: true })
      await run(
        "git",
        ["clone", "--depth", "1", "--branch", latest.tag, proxiedUrl(config.proxy, GITHUB_REPO_URL), stagingPath],
        {
          env,
        },
      )

      current.phase = "building"
      current.message = "正在安装依赖并构建新版本"
      await persist()
      const lockfilePath = join(stagingPath, "pnpm-lock.yaml")
      await writeFile(lockfilePath, proxyGithubTarballs(config.proxy, await readFile(lockfilePath, "utf8")))
      await run("pnpm", ["install", "--frozen-lockfile"], { cwd: stagingPath, env })
      await ensureUpstreamBuilt(stagingPath, home, env, run)
      await run("pnpm", ["run", "build"], { cwd: stagingPath, env })

      const job = {
        tag: latest.tag,
        version: latest.version,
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
      current = {
        ...current,
        phase: "success",
        currentVersion: latest.version,
        updateAvailable: false,
        error: undefined,
        message: `已更新到 v${latest.version}`,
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

  return {
    check,
    status,
    apply,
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
