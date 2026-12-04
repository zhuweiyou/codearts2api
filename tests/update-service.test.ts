import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, test, vi } from "vitest"

import { createUpdateService } from "../src/modules/update/update-service.ts"

const execFileAsync = promisify(execFile)
const dirs: string[] = []

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "c2a-update-"))
  dirs.push(root)
  const appRoot = join(root, "app")
  const home = join(root, "home")
  await mkdir(appRoot)
  await mkdir(home)
  await mkdir(join(appRoot, "web"))
  await mkdir(join(appRoot, "scripts"))
  await writeFile(join(appRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  await writeFile(join(appRoot, "web/index.html"), "<html></html>\n")
  await writeFile(join(appRoot, "scripts/version.mjs"), "export {}\n")
  return { root, appRoot, home }
}

async function stageUpstream(staging: string) {
  const packageDir = join(staging, "node_modules", "dsh-providers-hub")
  await mkdir(join(packageDir, "lib", "client"), { recursive: true })
  await writeFile(join(packageDir, "package.json"), '{"name":"dsh-providers-hub"}\n')
  for (const file of ["lib/index.js", "lib/provider-registry.js", "lib/client/jet-hub.js"]) {
    await writeFile(join(packageDir, file), "export {}\n")
  }
}

function release(tag = "v0.1.17") {
  return {
    tag_name: tag,
    name: tag,
    body: "- feat: online update",
    html_url: `https://github.com/2384418321/codearts2api/releases/tag/${tag}`,
    published_at: "2026-11-28T00:00:00Z",
    draft: false,
    prerelease: false,
  }
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  )
})

describe("update service", () => {
  test("checks the latest release through the configured proxy", async () => {
    const { appRoot, home } = await fixture()
    const requested: string[] = []
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async (input) => {
        requested.push(String(input))
        return new Response(JSON.stringify(release()), { status: 200 })
      },
    })

    const state = await service.check()
    expect(requested).toEqual([
      "https://gh-proxy.com/https://api.github.com/repos/2384418321/codearts2api/releases/latest",
    ])
    expect(state.latest?.version).toBe("0.1.17")
    expect(state.updateAvailable).toBe(true)
  })

  test("persists a validated proxy setting", async () => {
    const { appRoot, home } = await fixture()
    const service = createUpdateService({ appRoot, home, currentVersion: "0.1.16" })

    await service.saveProxy(" https://proxy.example.com/ ")
    expect((await service.status()).proxy).toBe("https://proxy.example.com")
    expect(JSON.parse(await readFile(join(home, "update-config.json"), "utf8")).proxy).toBe("https://proxy.example.com")
    await expect(service.saveProxy("file:///tmp/proxy")).rejects.toThrow("代理")
  })

  test("stages a release and writes a hook job without touching the running directory", async () => {
    const { appRoot, home } = await fixture()
    const calls: { command: string; args: string[] }[] = []
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      hookPath: "/usr/local/libexec/codearts2api-update-apply",
      sudo: false,
      now: () => "2026-11-28T00-00-00-000Z",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (command, args) => {
        calls.push({ command, args })
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(
            join(args.at(-1)!, "pnpm-lock.yaml"),
            "packages:\n  upstream:\n    resolution: {gitHosted: true, tarball: https://codeload.github.com/a/b/tar.gz/abc}\n",
          )
          await stageUpstream(args.at(-1)!)
        }
        if (command === "/usr/local/libexec/codearts2api-update-apply") {
          const job = JSON.parse(await readFile(join(home, "update-job.json"), "utf8"))
          const db = new DatabaseSync(join(home, "update-task-lock.sqlite"))
          try {
            db.prepare("UPDATE update_task_lock SET token = ?, pid = ? WHERE id = 1 AND token = ?").run(
              "hook-owner",
              999999,
              job.taskToken,
            )
          } finally {
            db.close()
          }
        }
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state.phase).toBe("success")
    expect(calls.slice(0, 3).map((call) => call.args[0])).toEqual(["clone", "install", "run"])
    expect(calls[0].args).toContain("https://gh-proxy.com/https://github.com/2384418321/codearts2api.git")
    expect(calls[1].args).toContain("--frozen-lockfile")
    expect(calls[2].args).toContain("build")

    const job = JSON.parse(await readFile(join(home, "update-job.json"), "utf8"))
    expect(job).toMatchObject({
      tag: "v0.1.17",
      version: "0.1.17",
      appRoot,
      home,
      healthUrl: "http://127.0.0.1:8080/healthz",
    })
    expect(job.stagingPath).not.toBe(appRoot)
    expect(job.taskToken).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(await readFile(join(job.stagingPath, "pnpm-lock.yaml"), "utf8")).toContain(
      "tarball: https://gh-proxy.com/https://codeload.github.com/a/b/tar.gz/abc",
    )
    expect(calls.at(-1)?.args).toEqual(["/usr/local/libexec/codearts2api-update-apply"])
    const lock = new DatabaseSync(join(home, "update-task-lock.sqlite"))
    try {
      expect(lock.prepare("SELECT token FROM update_task_lock WHERE id = 1").get()).toEqual({ token: "hook-owner" })
    } finally {
      lock.close()
    }
  })

  test("detaches hook stdio so service restart cannot terminate the deployment hook", async () => {
    const { appRoot, home } = await fixture()
    let hookStdio: unknown
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      hookPath: "/usr/local/libexec/codearts2api-update-apply",
      sudo: false,
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (_command, args, options) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(args.at(-1)!)
        }
        if (args[0] === "/usr/local/libexec/codearts2api-update-apply") hookStdio = options.stdio
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    await service.apply()
    expect(hookStdio).toBe("ignore")
  })

  test("preserves the successful hook state instead of overwriting it with applying", async () => {
    const { appRoot, home } = await fixture()
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      hookPath: "/usr/local/libexec/codearts2api-update-apply",
      sudo: false,
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (command, args) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(args.at(-1)!)
        }
        if (command === "/usr/local/libexec/codearts2api-update-apply") {
          await writeFile(
            join(home, "update-state.json"),
            JSON.stringify({ phase: "success", currentVersion: "0.1.17", updateAvailable: false }),
          )
        }
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state).toMatchObject({ phase: "success", currentVersion: "0.1.17", updateAvailable: false })
    expect(await service.status()).toMatchObject({ phase: "success" })
    expect(JSON.parse(await readFile(join(home, "update-state.json"), "utf8"))).toMatchObject({
      phase: "success",
      currentVersion: "0.1.17",
      updateAvailable: false,
    })
  })

  test("stamps the exact release version after proxy rewriting makes the staged checkout dirty", async () => {
    const { appRoot, home } = await fixture()
    let staged = ""
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (command, args, options) => {
        if (args[0] === "clone") {
          staged = args.at(-1)!
          await mkdir(join(staged, "scripts"), { recursive: true })
          await copyFile(join(process.cwd(), "scripts/version.mjs"), join(staged, "scripts/version.mjs"))
          await copyFile(join(process.cwd(), "package.json"), join(staged, "package.json"))
          await writeFile(
            join(staged, "pnpm-lock.yaml"),
            "packages:\n  upstream:\n    resolution: {gitHosted: true, tarball: https://codeload.github.com/a/b/tar.gz/abc}\n",
          )
          await stageUpstream(staged)
          await execFileAsync("git", ["init", "--quiet"], { cwd: staged })
          await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: staged })
          await execFileAsync("git", ["config", "user.name", "Test"], { cwd: staged })
          await execFileAsync("git", ["add", "."], { cwd: staged })
          await execFileAsync("git", ["commit", "--quiet", "-m", "release"], { cwd: staged })
          await execFileAsync("git", ["tag", "v0.1.17"], { cwd: staged })
        }
        if (command === "pnpm" && args[0] === "run") {
          await execFileAsync(process.execPath, ["scripts/version.mjs"], {
            cwd: staged,
            env: options.env,
          })
        }
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    await service.apply()
    const job = JSON.parse(await readFile(join(home, "update-job.json"), "utf8"))
    expect(await readFile(join(job.stagingPath, "src/generated/version.ts"), "utf8")).toContain('"0.1.17"')
  })

  test("leaves a built release ready for manual restart when no hook is configured", async () => {
    const { appRoot, home } = await fixture()
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (_command, args) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(args.at(-1)!)
        }
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state.phase).toBe("ready")
    expect(state.message).toContain("手动")
  })

  test("rejects a second apply while an update is running", async () => {
    const { appRoot, home } = await fixture()
    let releaseInstall: (() => void) | undefined
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (_command, args) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(args.at(-1)!)
        }
        if (args[0] === "install") await new Promise<void>((resolve) => (releaseInstall = resolve))
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const first = service.apply()
    for (let attempt = 0; attempt < 100 && !releaseInstall; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(releaseInstall).toBeTypeOf("function")
    await expect(service.apply()).rejects.toThrow("正在进行")
    await expect(service.check()).rejects.toThrow("正在进行")
    await expect(service.saveProxy("https://other.example.com")).rejects.toThrow("正在进行")
    releaseInstall?.()
    await first
  })

  test("rejects check and apply while a proxy setting is being saved", async () => {
    const { appRoot, home } = await fixture()
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
    })
    const saving = service.saveProxy("https://proxy.example.com")
    try {
      await expect(service.check()).rejects.toThrow("正在进行")
      await expect(service.apply()).rejects.toThrow("正在进行")
    } finally {
      await saving
    }
  })

  test("rejects mutations from a second process while an update task lock is active", async () => {
    const { appRoot, home } = await fixture()
    let releaseInstall: (() => void) | undefined
    const options = {
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (_command: string, args: string[]) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(args.at(-1)!)
        }
        if (args[0] === "install") await new Promise<void>((resolve) => (releaseInstall = resolve))
        return { stdout: "", stderr: "" }
      },
    }
    const first = createUpdateService(options)
    const second = createUpdateService(options)
    await first.check()
    const applying = first.apply()
    for (let attempt = 0; attempt < 100 && !releaseInstall; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(releaseInstall).toBeTypeOf("function")
    await expect(second.apply()).rejects.toThrow("正在进行")
    await expect(second.check()).rejects.toThrow("正在进行")
    await expect(second.saveProxy("https://other.example.com")).rejects.toThrow("正在进行")
    releaseInstall?.()
    await applying
  })

  test("recovers a stale task lock and interrupted busy state after a restart", async () => {
    const { appRoot, home } = await fixture()
    await writeFile(
      join(home, "update-state.json"),
      JSON.stringify({
        currentVersion: "0.1.16",
        proxy: "https://gh-proxy.com/",
        phase: "applying",
        updateAvailable: true,
        sourceUpdateSupported: true,
      }),
    )
    const lockFile = join(home, "update-task-lock.sqlite")
    const lock = new DatabaseSync(lockFile)
    lock.exec("CREATE TABLE update_task_lock (id INTEGER PRIMARY KEY, pid INTEGER, token TEXT, created_at TEXT)")
    lock.prepare("INSERT INTO update_task_lock VALUES (1, ?, ?, ?)").run(999999, "stale", new Date().toISOString())
    lock.close()
    const service = createUpdateService({ appRoot, home, currentVersion: "0.1.16" })

    const state = await service.status()
    expect(state.phase).toBe("failed")
    expect(state.error).toContain("上次更新中断")
    const check = new DatabaseSync(lockFile)
    try {
      expect(check.prepare("SELECT pid FROM update_task_lock WHERE id = 1").get()).toBeUndefined()
    } finally {
      check.close()
    }
  })

  test("rejects source updates when the runtime has no build inputs", async () => {
    const { appRoot, home } = await fixture()
    await rm(join(appRoot, "pnpm-lock.yaml"))
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }))
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run,
    })

    await service.check()
    const state = await service.apply()
    expect(state.sourceUpdateSupported).toBe(false)
    expect(state.phase).toBe("failed")
    expect(state.error).toContain("镜像")
    expect(run).not.toHaveBeenCalled()
  })

  test("removes the staged build after a failed update", async () => {
    const { appRoot, home } = await fixture()
    let staged = ""
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (_command, args) => {
        if (args[0] === "clone") {
          staged = args.at(-1)!
          await mkdir(staged, { recursive: true })
          await writeFile(join(staged, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(staged)
        }
        if (args[0] === "run") throw new Error("build failed")
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state.phase).toBe("failed")
    expect(await readdir(join(home, "updates"))).toEqual([])
  })

  test("rebuilds missing upstream git-dependency outputs before building", async () => {
    const { appRoot, home } = await fixture()
    let staged = ""
    let rebuilt = false
    const fallbackDirs: string[] = []
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (command, args, options) => {
        if (args[0] === "clone") {
          staged = args.at(-1)!
          await mkdir(staged, { recursive: true })
          await writeFile(join(staged, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          const packageDir = join(staged, "node_modules", "dsh-providers-hub")
          await mkdir(join(packageDir, "src"), { recursive: true })
          await writeFile(join(packageDir, "package.json"), '{"name":"dsh-providers-hub"}\n')
          await writeFile(join(packageDir, "src/index.ts"), "export {}\n")
        }
        if (command === "pnpm" && args[0] === "install" && options.cwd !== staged) {
          const source = options.cwd!
          fallbackDirs.push(source)
          await mkdir(join(source, "lib", "client"), { recursive: true })
          for (const file of ["lib/index.js", "lib/provider-registry.js", "lib/client/jet-hub.js"]) {
            await writeFile(join(source, file), "export {}\n")
          }
          rebuilt = true
        }
        if (command === "pnpm" && args[0] === "run" && args[1] === "build") {
          rebuilt = existsSync(join(staged, "node_modules", "dsh-providers-hub", "lib", "provider-registry.js"))
        }
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state.phase).toBe("ready")
    expect(rebuilt).toBe(true)
    expect(fallbackDirs).toHaveLength(1)
    expect(fallbackDirs[0]).not.toBe(staged)
    expect(await readdir(join(home, "updates"))).toEqual([staged.split(/[\\/]/).at(-1)])
  })

  test("fails clearly when the upstream dependency cannot produce build outputs", async () => {
    const { appRoot, home } = await fixture()
    let prepared = false
    let built = false
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (command, args) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          const packageDir = join(args.at(-1)!, "node_modules", "dsh-providers-hub")
          await mkdir(join(packageDir, "src"), { recursive: true })
          await writeFile(join(packageDir, "package.json"), '{"name":"dsh-providers-hub"}\n')
          await writeFile(join(packageDir, "src/index.ts"), "export {}\n")
        }
        if (command === "pnpm" && args[0] === "run" && args[1] === "prepare") prepared = true
        if (command === "pnpm" && args[0] === "run" && args[1] === "build") built = true
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state.phase).toBe("failed")
    expect(state.error).toContain("dsh-providers-hub")
    expect(state.error).toContain("构建产物")
    expect(prepared).toBe(true)
    expect(built).toBe(false)
    expect(await readdir(join(home, "updates"))).toEqual([])
  })

  test("records a failed build and allows retry", async () => {
    const { appRoot, home } = await fixture()
    const service = createUpdateService({
      appRoot,
      home,
      currentVersion: "0.1.16",
      fetchImpl: async () => new Response(JSON.stringify(release()), { status: 200 }),
      run: async (_command, args) => {
        if (args[0] === "clone") {
          await mkdir(args.at(-1)!, { recursive: true })
          await writeFile(join(args.at(-1)!, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
          await stageUpstream(args.at(-1)!)
        }
        if (args[0] === "run") throw new Error("build failed")
        return { stdout: "", stderr: "" }
      },
    })

    await service.check()
    const state = await service.apply()
    expect(state.phase).toBe("failed")
    expect(state.error).toContain("build failed")
  })
})
