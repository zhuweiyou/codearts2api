import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { DatabaseSync } from "node:sqlite"

import { afterEach, expect, test } from "vitest"

const execFileAsync = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test("serializes stale-lock recovery across independent processes", async () => {
  const root = await mkdtemp(join(tmpdir(), "c2a-lock-process-race-"))
  roots.push(root)
  const appRoot = join(root, "app")
  const home = join(root, "home")
  const releaseFile = join(root, "release")
  await mkdir(appRoot)
  await mkdir(join(appRoot, "web"))
  await mkdir(join(appRoot, "scripts"))
  await mkdir(home)
  await writeFile(join(appRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  await writeFile(join(appRoot, "web", "index.html"), "web\n")
  await writeFile(join(appRoot, "scripts", "version.mjs"), "version\n")

  const lockFile = join(home, "update-task-lock.sqlite")
  const seed = new DatabaseSync(lockFile)
  seed.exec("CREATE TABLE update_task_lock (id INTEGER PRIMARY KEY, pid INTEGER, token TEXT, created_at TEXT)")
  seed.prepare("INSERT INTO update_task_lock VALUES (1, ?, ?, ?)").run(999999, "stale", new Date().toISOString())
  seed.close()

  const serviceUrl = pathToFileURL(join(process.cwd(), "src/modules/update/update-service.ts")).href
  const worker = `
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createUpdateService } from ${JSON.stringify(serviceUrl)}
const [home, appRoot, marker, releaseFile] = process.argv.slice(1)
const service = createUpdateService({
  appRoot,
  home,
  currentVersion: "0.1.16",
  fetchImpl: async () => new Response(JSON.stringify({ tag_name: "v0.1.17", name: "v0.1.17", draft: false, prerelease: false }), { status: 200 }),
  run: async (_command, args) => {
    if (args[0] === "clone") {
      const staging = args.at(-1)
      await mkdir(staging, { recursive: true })
      await writeFile(join(staging, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\\n")
    }
    if (args[0] === "install") {
      await writeFile(marker, "ready")
      while (!existsSync(releaseFile)) await delay(20)
    }
    return { stdout: "", stderr: "" }
  },
})
try {
  const state = await service.apply()
  console.log(JSON.stringify({ status: "entered", phase: state.phase }))
} catch (error) {
  console.log(JSON.stringify({ status: error.message.includes("正在进行") ? "busy" : "failed", error: error.message }))
}
`

  const markers = Array.from({ length: 8 }, (_, index) => join(root, `entered-${index}`))
  const pending = markers.map((marker) =>
    execFileAsync(
      process.execPath,
      ["--import", "vite-plus/register", "--input-type=module", "-e", worker, home, appRoot, marker, releaseFile],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true },
    ),
  )

  let settledBeforeRelease = 0
  const outcomes = pending.map((promise) =>
    promise.then((result) => {
      settledBeforeRelease += 1
      return JSON.parse(result.stdout.trim().split("\n").at(-1)!)
    }),
  )

  for (let attempt = 0; attempt < 500 && settledBeforeRelease < 7; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const settledAtRelease = settledBeforeRelease
  await writeFile(releaseFile, "go")
  const results = await Promise.all(outcomes)

  expect(settledAtRelease).toBe(7)
  expect(markers.filter((marker) => existsSync(marker))).toHaveLength(1)
  expect(results.filter((result) => result.status === "entered")).toHaveLength(1)
  expect(results.filter((result) => result.status === "busy")).toHaveLength(7)
  expect(results.some((result) => result.status === "failed")).toBe(false)

  const lock = new DatabaseSync(lockFile)
  try {
    expect(lock.prepare("SELECT pid FROM update_task_lock WHERE id = 1").get()).toBeUndefined()
  } finally {
    lock.close()
  }
  expect((await readdir(home)).some((name) => name.startsWith(".update-task"))).toBe(false)
})
