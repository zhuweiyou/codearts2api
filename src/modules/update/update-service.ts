import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { promisify } from "node:util"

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

  const taskLockDir = join(home, "update-task.lock")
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

  async function taskLockActive() {
    const lock = await readJson(join(taskLockDir, "owner.json"))
    if (lock && pidAlive(lock.pid)) return true
    await rm(taskLockDir, { recursive: true, force: true })
    return false
  }

  async function acquireTaskLock() {
    await mkdir(home, { recursive: true })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const temporary = await mkdtemp(join(home, ".update-task-"))
      const token = randomUUID()
      try {
        await writeFile(join(temporary, "owner.json"), JSON.stringify({ pid: process.pid, token, createdAt: now() }))
        await rename(temporary, taskLockDir)
        return token
      } catch (error) {
        await rm(temporary, { recursive: true, force: true })
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") throw error
        if (await taskLockActive()) throw new Error("已有更新任务正在进行")
        await rm(taskLockDir, { recursive: true, force: true })
      }
    }
    throw new Error("已有更新任务正在进行")
  }

  async function releaseTaskLock(token: string) {
    if (!token) return
    const lock = await readJson(join(taskLockDir, "owner.json"))
    if (lock?.token === token) await rm(taskLockDir, { recursive: true, force: true })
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
      await run("pnpm", ["run", "build"], { cwd: stagingPath, env })

      const job = {
        tag: latest.tag,
        version: latest.version,
        previousVersion: options.currentVersion,
        appRoot,
        home,
        stagingPath,
        healthUrl,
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
