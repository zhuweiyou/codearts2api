import { execFile } from "node:child_process"
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, describe, expect, test } from "vitest"

const execFileAsync = promisify(execFile)
const dirs: string[] = []
const hook = join(process.cwd(), "scripts/codearts2api-update-apply.sh").replaceAll("\\", "/")

function quote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

async function fixture(options: { homeName?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "c2a-hook-"))
  dirs.push(root)
  const appRoot = join(root, "app")
  const home = join(appRoot, options.homeName ?? "data")
  const staging = join(home, "updates", "v0.1.17-test")
  const bin = join(root, "bin")
  const config = join(root, "update.env")
  const sealed = join(root, "sealed")
  const calls = join(root, "calls.log")
  const healthFail = join(root, "health-fail")
  const mutationMarker = join(root, "data-mutated")
  await mkdir(join(appRoot, "dist-server"), { recursive: true })
  await mkdir(join(appRoot, "dist"), { recursive: true })
  await mkdir(join(home, "jet-hub"), { recursive: true })
  await mkdir(join(staging, "dist-server"), { recursive: true })
  await mkdir(join(staging, "dist"), { recursive: true })
  await mkdir(bin)
  await writeFile(join(appRoot, "old-version"), "old\n")
  await writeFile(join(home, "jet-hub", "keep.txt"), "credentials-placeholder\n")
  await writeFile(join(staging, "new-version"), "new\n")
  await writeFile(join(staging, "dist-server", "index.js"), "new\n")
  await writeFile(join(staging, "dist", "index.html"), "new\n")
  await writeFile(join(staging, "package.json"), "{}\n")
  await writeFile(join(staging, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  await writeFile(
    config,
    [
      `CODEARTS2API_APP_ROOT=${quote(appRoot)}`,
      `CODEARTS2API_HOME=${quote(home)}`,
      `CODEARTS2API_SEALED_DIR=${quote(sealed)}`,
      `CODEARTS2API_NODE_BIN=${quote(process.execPath)}`,
      `CODEARTS2API_SERVICE=codearts2api.service`,
      `CODEARTS2API_HEALTH_URL=http://127.0.0.1:18080/healthz`,
      "CODEARTS2API_HEALTH_ATTEMPTS=1",
      "CODEARTS2API_HEALTH_INTERVAL=0",
      "CODEARTS2API_SKIP_SCOPE=1",
      "CODEARTS2API_SKIP_FLOCK=1",
      "CODEARTS2API_SKIP_CHOWN=1",
      "CODEARTS2API_SKIP_REALPATH=1",
      "CODEARTS2API_WRITE_UNIT=0",
      "",
    ].join("\n"),
  )
  await writeFile(
    join(bin, "systemctl"),
    `#!/bin/sh
printf "%s\\n" "$*" >> "$CALL_LOG"
if [ "$1" = restart ] && [ "$MUTATE_DATA" = 1 ] && [ ! -f "$MUTATION_MARKER" ]; then
  printf 'mutated-by-new-version\\n' > "$CODEARTS2API_HOME/jet-hub/keep.txt"
  : > "$MUTATION_MARKER"
fi
`,
  )
  await writeFile(
    join(bin, "curl"),
    '#!/bin/sh\nif [ -f "$HEALTH_FAIL_FILE" ]; then exit 1; fi\nprintf \'{"ok":true,"version":"0.1.17"}\\n\'\n',
  )
  const { chmod } = await import("node:fs/promises")
  await chmod(join(bin, "systemctl"), 0o755)
  await chmod(join(bin, "curl"), 0o755)
  const job = {
    tag: "v0.1.17",
    version: "0.1.17",
    previousVersion: "0.1.16",
    appRoot,
    home,
    stagingPath: staging,
    healthUrl: "http://127.0.0.1:18080/healthz",
  }
  await writeFile(join(home, "update-job.json"), JSON.stringify(job))
  await mkdir(join(home, "update-task.lock"))
  await writeFile(join(home, "update-task.lock", "owner.json"), JSON.stringify({ pid: 999999, token: "old-owner" }))
  const env = {
    ...process.env,
    CODEARTS2API_UPDATE_CONFIG: config,
    CODEARTS2API_UPDATE_SCOPE: "1",
    CODEARTS2API_HOME: home,
    CALL_LOG: calls,
    HEALTH_FAIL_FILE: healthFail,
    MUTATE_DATA: "0",
    MUTATION_MARKER: mutationMarker,
    PATH: `${bin}:${process.env.PATH}`,
  }
  return { root, appRoot, home, staging, config, calls, healthFail, env, job }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("online update deployment hook", () => {
  test("rejects a job that does not match the root-owned deployment config", async () => {
    const { appRoot, home, calls, env, job } = await fixture()
    await writeFile(join(home, "update-job.json"), JSON.stringify({ ...job, appRoot: "/tmp/other" }))
    await expect(execFileAsync("bash", [hook], { env })).rejects.toThrow()
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    await expect(readFile(calls, "utf8")).rejects.toThrow()
  })

  test("rejects a symlinked staging parent before stopping the service", async () => {
    const { root, home, staging, config, calls, env } = await fixture()
    const outside = join(root, "outside")
    await mkdir(outside)
    await rename(staging, join(outside, "v0.1.17-test"))
    await rm(join(home, "updates"), { recursive: true })
    await symlink(outside, join(home, "updates"), "junction")
    await writeFile(config, (await readFile(config, "utf8")).replace("CODEARTS2API_SKIP_REALPATH=1\n", ""))

    await expect(execFileAsync("bash", [hook], { env })).rejects.toThrow()
    expect(await readFile(join(outside, "v0.1.17-test", "new-version"), "utf8")).toBe("new\n")
    await expect(readFile(calls, "utf8")).rejects.toThrow()
  })

  test("rejects a symlinked root configuration before sourcing it", async () => {
    const { root, appRoot, config, calls, env } = await fixture()
    const target = join(root, "real-update.env")
    await rename(config, target)
    await symlink(target, config)

    await expect(execFileAsync("bash", [hook], { env })).rejects.toThrow()
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    await expect(readFile(calls, "utf8")).rejects.toThrow()
  })

  test("rejects cross-filesystem staging before stopping the service", async () => {
    const { root, appRoot, config, calls, env } = await fixture()
    await writeFile(
      join(root, "bin", "stat"),
      `#!/bin/sh
case "$*" in
  *"$SEALED_PATH"*) printf '999\\n'; exit 0 ;;
esac
exec /usr/bin/stat "$@"
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "stat"), 0o755)
    const sealed = join(root, "sealed")
    await writeFile(config, (await readFile(config, "utf8")).replace(/CODEARTS2API_SEALED_DIR=.*\n/, ""))

    await expect(
      execFileAsync("bash", [hook], { env: { ...env, CODEARTS2API_SEALED_DIR: sealed, SEALED_PATH: sealed } }),
    ).rejects.toThrow()
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    await expect(readFile(calls, "utf8")).rejects.toThrow()
  })

  test("claims the task lock before stopping the old service", async () => {
    const { root, home, env } = await fixture()
    const lockAtStop = join(root, "lock-at-stop")
    await writeFile(join(home, "update-task.lock", "owner.json"), JSON.stringify({ pid: 999999, token: "old-owner" }))
    await writeFile(
      join(root, "bin", "systemctl"),
      `#!/bin/sh
printf "%s\\n" "$*" >> "$CALL_LOG"
if [ "$1" = stop ]; then
  cp -- "$CODEARTS2API_HOME/update-task.lock/owner.json" "$LOCK_AT_STOP"
fi
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "systemctl"), 0o755)

    await execFileAsync("bash", [hook], { env: { ...env, LOCK_AT_STOP: lockAtStop } })
    const claimed = JSON.parse(await readFile(lockAtStop, "utf8"))
    expect(claimed.pid).toBeTypeOf("number")
    expect(claimed.pid).toBeGreaterThan(0)
    expect(claimed.pid).not.toBe(999999)
    expect(claimed.token).toBeTypeOf("string")
  })

  test("switches the built release, preserves data and records success", async () => {
    const { appRoot, home, staging, calls, env } = await fixture()
    await execFileAsync("bash", [hook], { env })
    expect(await readFile(join(appRoot, "new-version"), "utf8")).toBe("new\n")
    expect(await readFile(join(home, "jet-hub", "keep.txt"), "utf8")).toBe("credentials-placeholder\n")
    expect(await readFile(calls, "utf8")).toContain("restart codearts2api.service")
    const state = JSON.parse(await readFile(join(home, "update-state.json"), "utf8"))
    expect(state).toMatchObject({ phase: "success", currentVersion: "0.1.17", updateAvailable: false })
    await expect(readFile(join(staging, "new-version"), "utf8")).rejects.toThrow()
  })

  test("preserves the configured state directory when it is not named data", async () => {
    const { appRoot, home, env } = await fixture({ homeName: "state" })
    await execFileAsync("bash", [hook], { env })
    expect(await readFile(join(appRoot, "new-version"), "utf8")).toBe("new\n")
    expect(await readFile(join(home, "jet-hub", "keep.txt"), "utf8")).toBe("credentials-placeholder\n")
  })

  test("rejects a staging directory replaced after the initial job validation", async () => {
    const { root, appRoot, staging, env } = await fixture()
    const sentinel = join(root, "sentinel")
    await mkdir(sentinel)
    await writeFile(join(sentinel, "do-not-move"), "unchanged\n")
    await writeFile(
      join(root, "bin", "systemctl"),
      `#!/bin/sh
printf "%s\\n" "$*" >> "$CALL_LOG"
if [ "$1" = stop ]; then
  rm -rf -- "$STAGING_PATH"
  ln -s -- "$SENTINEL_PATH" "$STAGING_PATH"
fi
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "systemctl"), 0o755)
    await expect(
      execFileAsync("bash", [hook], {
        env: { ...env, STAGING_PATH: staging, SENTINEL_PATH: sentinel },
      }),
    ).rejects.toThrow()
    expect(await readFile(join(sentinel, "do-not-move"), "utf8")).toBe("unchanged\n")
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    await expect(readFile(join(appRoot, "do-not-move"), "utf8")).rejects.toThrow()
  })

  test.runIf(process.platform === "linux")(
    "keeps the validated staging parent pinned when it is replaced after the service stops",
    async () => {
      const { root, appRoot, home, env } = await fixture()
      const realUpdates = join(root, "real-updates")
      const outside = join(root, "outside")
      const sentinel = join(outside, "do-not-move")
      await mkdir(outside)
      await writeFile(sentinel, "unchanged\n")
      await writeFile(
        join(root, "bin", "systemctl"),
        `#!/bin/sh
printf "%s\\n" "$*" >> "$CALL_LOG"
if [ "$1" = stop ]; then
  mv -- "$UPDATES_PATH" "$REAL_UPDATES"
  ln -s -- "$OUTSIDE_PATH" "$UPDATES_PATH"
fi
`,
      )
      const { chmod } = await import("node:fs/promises")
      await chmod(join(root, "bin", "systemctl"), 0o755)

      await execFileAsync("bash", [hook], {
        env: { ...env, UPDATES_PATH: join(home, "updates"), REAL_UPDATES: realUpdates, OUTSIDE_PATH: outside },
      })
      expect(await readFile(join(appRoot, "new-version"), "utf8")).toBe("new\n")
      expect(await readFile(sentinel, "utf8")).toBe("unchanged\n")
      await expect(readFile(join(realUpdates, "v0.1.17-test", "new-version"), "utf8")).rejects.toThrow()
      const state = JSON.parse(await readFile(join(home, "update-state.json"), "utf8"))
      expect(state.phase).toBe("success")
    },
  )

  test("restores the untouched data snapshot when the health check fails after the new version mutates state", async () => {
    const { appRoot, home, calls, healthFail, env, root } = await fixture()
    await writeFile(healthFail, "fail\n")
    await expect(execFileAsync("bash", [hook], { env: { ...env, MUTATE_DATA: "1" } })).rejects.toThrow()
    expect(await readFile(join(root, "data-mutated"), "utf8")).toBe("")
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    expect(await readFile(join(home, "jet-hub", "keep.txt"), "utf8")).toBe("credentials-placeholder\n")
    expect((await readFile(calls, "utf8")).match(/restart codearts2api.service/g)).toHaveLength(2)
    const failed = (await readdir(root)).find((name) => name.startsWith(".app.update-failed-"))
    expect(failed).toBeTruthy()
    expect(await readFile(join(root, failed!, "data/jet-hub/keep.txt"), "utf8")).toBe("mutated-by-new-version\n")
    const state = JSON.parse(await readFile(join(home, "update-state.json"), "utf8"))
    expect(state.phase).toBe("failed")
    expect(state.error).toContain("健康检查")
  })

  test("rejects a health response from a stale or unrelated listener", async () => {
    const { root, appRoot, home, calls, env } = await fixture()
    await writeFile(join(root, "bin", "curl"), '#!/bin/sh\nprintf \'{"ok":true,"version":"0.1.16"}\\n\'\n')
    await expect(execFileAsync("bash", [hook], { env })).rejects.toThrow()
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    expect((await readFile(calls, "utf8")).match(/restart codearts2api.service/g)).toHaveLength(2)
    const state = JSON.parse(await readFile(join(home, "update-state.json"), "utf8"))
    expect(state.phase).toBe("failed")
    expect(state.error).toContain("健康检查")
  })

  test("rejects a symlink at the root-owned update lock path", async () => {
    const { root, appRoot, config, env } = await fixture()
    const runtime = join(root, "runtime")
    const sentinel = join(root, "lock-sentinel")
    await mkdir(runtime)
    await writeFile(sentinel, "unchanged\n")
    await symlink(sentinel, join(runtime, "apply.lock"))
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace("CODEARTS2API_SKIP_FLOCK=1", "CODEARTS2API_SKIP_FLOCK=0"),
    )
    await expect(
      execFileAsync("bash", [hook], {
        env: { ...env, CODEARTS2API_LOCK_DIR: runtime },
      }),
    ).rejects.toThrow()
    expect(await readFile(sentinel, "utf8")).toBe("unchanged\n")
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
  })

  test("does not follow a symlink planted at the atomic state temporary path", async () => {
    const { root, appRoot, config, env } = await fixture()
    const sentinel = join(root, "state-sentinel")
    const preload = join(root, "state-symlink-preload.cjs")
    await writeFile(sentinel, "unchanged\n")
    await writeFile(
      preload,
      `const fs = require("node:fs")
const path = require("node:path")
function plant(file) {
  if (typeof file !== "string") return
  const name = path.basename(file)
  if (!name.startsWith(".update-state.") || !name.endsWith(".tmp")) return
  try { fs.symlinkSync(process.env.STATE_SENTINEL, file) } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
}
const writeFileSync = fs.writeFileSync
fs.writeFileSync = function (file, ...args) {
  plant(file)
  return writeFileSync.call(this, file, ...args)
}
const openSync = fs.openSync
fs.openSync = function (file, flags, ...args) {
  if (typeof flags === "string" && flags.includes("wx")) plant(file)
  return openSync.call(this, file, flags, ...args)
}
`,
    )
    await writeFile(
      join(root, "bin", "node"),
      '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "$REAL_NODE" --require "$NODE_PRELOAD" "$@"\n',
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "node"), 0o755)
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace(
        `CODEARTS2API_NODE_BIN=${quote(process.execPath)}`,
        `CODEARTS2API_NODE_BIN=${quote(join(root, "bin", "node"))}`,
      ),
    )
    await expect(
      execFileAsync("bash", [hook], {
        env: {
          ...env,
          REAL_NODE: process.execPath.replaceAll("\\", "/"),
          NODE_PRELOAD: preload,
          STATE_SENTINEL: sentinel,
        },
      }),
    ).rejects.toThrow()
    expect(await readFile(sentinel, "utf8")).toBe("unchanged\n")
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
  })

  test("restores the old release if the process exits after moving the new directory into place", async () => {
    const { root, appRoot, env } = await fixture()
    await writeFile(
      join(root, "bin", "mv"),
      `#!/bin/sh
source=$2
case "$source" in
  *.update-next-*) /usr/bin/mv "$@"; exit 1 ;;
esac
exec /usr/bin/mv "$@"
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "mv"), 0o755)
    await expect(execFileAsync("bash", [hook], { env })).rejects.toThrow()
    expect(await readFile(join(appRoot, "old-version"), "utf8")).toBe("old\n")
    await expect(readFile(join(appRoot, "new-version"), "utf8")).rejects.toThrow()
  })

  test("retains the original backup when rollback cannot restore it", async () => {
    const { root, appRoot, healthFail, env } = await fixture()
    await writeFile(healthFail, "fail\n")
    await writeFile(
      join(root, "bin", "mv"),
      `#!/bin/sh
source=$2
case "$source" in
  *.update-backup-*) exit 1 ;;
esac
exec /usr/bin/mv "$@"
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "mv"), 0o755)
    await expect(execFileAsync("bash", [hook], { env })).rejects.toThrow()
    const backup = (await readdir(root)).find((name) => name.startsWith(".app.update-backup-"))
    expect(backup).toBeTruthy()
    expect(await readFile(join(root, backup!, "old-version"), "utf8")).toBe("old\n")
    await expect(readFile(join(appRoot, "old-version"), "utf8")).rejects.toThrow()
  })

  test("changes state ownership without dereferencing the file", async () => {
    const { root, config, env } = await fixture()
    const chownLog = join(root, "chown.log")
    await writeFile(
      config,
      (await readFile(config, "utf8"))
        .replace("CODEARTS2API_SKIP_CHOWN=1", "CODEARTS2API_SKIP_CHOWN=0")
        .concat("CODEARTS2API_USER=www\nCODEARTS2API_GROUP=www\n"),
    )
    await writeFile(join(root, "bin", "chown"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CHOWN_LOG"\n')
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "chown"), 0o755)
    await execFileAsync("bash", [hook], { env: { ...env, CHOWN_LOG: chownLog } })
    const calls = (await readFile(chownLog, "utf8")).trim().split("\n")
    const stateCalls = calls.filter((call) => call.endsWith("/update-state.json"))
    expect(stateCalls.length).toBeGreaterThan(0)
    expect(stateCalls.every((call) => call.startsWith("-h www:www "))).toBe(true)
  })

  test("clears immutable attributes before removing the old backup", async () => {
    const { root, appRoot, env } = await fixture()
    const chattrMarker = join(root, "chattr-called")
    await writeFile(
      join(root, "bin", "chattr"),
      `#!/bin/sh
printf "%s\\n" "$*" > "$CHATTR_MARKER"
`,
    )
    await writeFile(
      join(root, "bin", "rm"),
      `#!/bin/sh
case "$*" in
  *".app.update-backup-"*) [ -f "$CHATTR_MARKER" ] || { echo "immutable cleanup failed" >&2; exit 1; } ;;
esac
exec /usr/bin/rm "$@"
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "chattr"), 0o755)
    await chmod(join(root, "bin", "rm"), 0o755)

    await execFileAsync("bash", [hook], { env: { ...env, CHATTR_MARKER: chattrMarker } })

    expect(await readFile(join(appRoot, "new-version"), "utf8")).toBe("new\n")
    expect(await readFile(chattrMarker, "utf8")).toContain("-R -ia")
    expect((await readdir(root)).some((name) => name.startsWith(".app.update-backup-"))).toBe(false)
  })

  test("keeps the healthy release when old-backup cleanup fails", async () => {
    const { root, appRoot, home, env } = await fixture()
    await writeFile(
      join(root, "bin", "rm"),
      `#!/bin/sh
case "$*" in
  *".app.update-backup-"*) echo "cleanup failed" >&2; exit 1 ;;
esac
exec /usr/bin/rm "$@"
`,
    )
    const { chmod } = await import("node:fs/promises")
    await chmod(join(root, "bin", "rm"), 0o755)
    await execFileAsync("bash", [hook], { env })
    expect(await readFile(join(appRoot, "new-version"), "utf8")).toBe("new\n")
    const state = JSON.parse(await readFile(join(home, "update-state.json"), "utf8"))
    expect(state).toMatchObject({ phase: "success", currentVersion: "0.1.17" })
    expect((await readdir(root)).some((name) => name.startsWith(".app.update-backup-"))).toBe(true)
  })
})
