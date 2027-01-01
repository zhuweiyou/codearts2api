import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { fetchVersionStatus } from "../web/api/version.ts"
import {
  compareReleaseVersions,
  createVersionService,
  resolveCurrentVersion,
  resolveProxyDecision,
  type VersionStatus,
} from "../src/modules/version/version.service.ts"
import { startTestApp } from "./helpers"

const JSON_ACCEPT = { accept: "application/json" }

function makeRepo(
  options: {
    version?: string
    upstreamDependency?: string
    upstreamVersion?: string
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "c2a-version-"))
  const pkg: any = { name: "codearts2api", version: options.version ?? "0.0.0" }
  if (options.upstreamDependency !== undefined) {
    pkg.dependencies = { "dsh-providers-hub": options.upstreamDependency }
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg), "utf8")
  if (options.upstreamVersion !== undefined) {
    const modules = join(dir, "node_modules", "dsh-providers-hub")
    mkdirSync(modules, { recursive: true })
    writeFileSync(join(modules, "package.json"), JSON.stringify({ version: options.upstreamVersion }), "utf8")
  }
  return dir
}

function fakeGit(rev: string | null, tag: string | null) {
  return (args: string[]) => {
    if (args[0] === "rev-parse") return rev
    if (args[0] === "describe") return tag
    return null
  }
}

test("版本优先级：环境变量 > package.json > git tag > 0.0.0-dev.<sha> > 0.0.0-dev", () => {
  const dir = makeRepo({ version: "1.2.3" })
  try {
    const fromEnv = resolveCurrentVersion({
      cwd: dir,
      env: { CODEARTS2API_VERSION: "v2.0.0", CODEARTS2API_REVISION: "abcdef1234567890" },
      execGit: fakeGit("1111111111111111", "v9.9.9"),
    })
    assert.equal(fromEnv.version, "2.0.0")
    assert.equal(fromEnv.isRelease, true)
    assert.equal(fromEnv.displayVersion, "v2.0.0")
    assert.equal(fromEnv.revision, "abcdef1234567890")
    assert.equal(fromEnv.shortRevision, "abcdef1")

    const fromPkg = resolveCurrentVersion({
      cwd: dir,
      env: {},
      execGit: fakeGit("1111111111111111", "v9.9.9"),
    })
    assert.equal(fromPkg.version, "1.2.3")
    assert.equal(fromPkg.displayVersion, "v1.2.3")

    const tagOnly = makeRepo({ version: "0.0.0" })
    try {
      const fromTag = resolveCurrentVersion({
        cwd: tagOnly,
        env: {},
        execGit: fakeGit("1111111111111111", "v3.4.5"),
      })
      assert.equal(fromTag.version, "3.4.5")
      assert.equal(fromTag.displayVersion, "v3.4.5")
      assert.equal(fromTag.revision, "1111111111111111")
      assert.equal(fromTag.shortRevision, "1111111")
    } finally {
      rmSync(tagOnly, { recursive: true, force: true })
    }

    const devSha = resolveCurrentVersion({
      cwd: tagOnly,
      env: {},
      execGit: fakeGit("2222222222222222", null),
    })
    assert.equal(devSha.version, "0.0.0-dev.2222222")
    assert.equal(devSha.isRelease, false)
    assert.equal(devSha.displayVersion, "dev (2222222)")

    const devBare = resolveCurrentVersion({
      cwd: tagOnly,
      env: {},
      execGit: fakeGit(null, null),
    })
    assert.equal(devBare.version, "0.0.0-dev")
    assert.equal(devBare.displayVersion, "dev")
    assert.equal(devBare.revision, null)
    assert.equal(devBare.shortRevision, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("上游包版本与锁定提交可读；读不到时为 null", () => {
  const dir = makeRepo({
    upstreamDependency: "git+https://github.com/iJetLi/dsh-providers-hub.git#1ba0f5ed42dba33a3f142786f0f1075f11529ace",
    upstreamVersion: "0.3.0",
  })
  try {
    const info = resolveCurrentVersion({ cwd: dir, env: {}, execGit: fakeGit(null, null) })
    assert.equal(info.upstream.packageName, "dsh-providers-hub")
    assert.equal(info.upstream.version, "0.3.0")
    assert.equal(info.upstream.commit, "1ba0f5ed42dba33a3f142786f0f1075f11529ace")
    assert.equal(info.upstream.shortCommit, "1ba0f5e")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const empty = makeRepo()
  try {
    const info = resolveCurrentVersion({ cwd: empty, env: {}, execGit: fakeGit(null, null) })
    assert.equal(info.upstream.version, null)
    assert.equal(info.upstream.commit, null)
    assert.equal(info.upstream.shortCommit, null)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test("版本号比较：按三段数字比较，非法返回 null", () => {
  assert.equal(compareReleaseVersions("1.2.3", "1.2.3"), 0)
  assert.equal(compareReleaseVersions("v1.2.3", "1.2.4"), -1)
  assert.equal(compareReleaseVersions("2.0.0", "1.9.9"), 1)
  assert.equal(compareReleaseVersions("1.2", "1.2.3"), null)
  assert.equal(compareReleaseVersions("abc", "1.2.3"), null)
})

test("开发版当前版本恒为 hasUpdate=false", async (t) => {
  const dir = makeRepo({ version: "0.0.0" })
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  let calls = 0
  const service = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () => {
      calls += 1
      return new Response(JSON.stringify({ tag_name: "v9.9.9", name: "n", published_at: "2024-01-01T00:00:00Z" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as unknown as typeof fetch,
  })
  const status = await service.getStatus({ check: true })
  assert.equal(status.current.isRelease, false)
  assert.equal(status.hasUpdate, false)
  assert.equal(status.latest?.version, "9.9.9")
  assert.equal(calls, 1)
})

test("正式版当前版本：latest 更大时 hasUpdate=true", async (t) => {
  const dir = makeRepo({ version: "1.0.0" })
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const service = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () =>
      new Response(JSON.stringify({ tag_name: "v1.1.0", name: "n", published_at: "2024-01-01T00:00:00Z" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  })
  const status = await service.getStatus({ check: true })
  assert.equal(status.hasUpdate, true)
})

test("前端请求参数：check=1&fresh=1 落到 query 上", async () => {
  const original = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (input: any) => {
    urls.push(String(input))
    return new Response(JSON.stringify({ current: {}, latest: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as unknown as typeof fetch
  try {
    await fetchVersionStatus()
    await fetchVersionStatus({ check: true })
    await fetchVersionStatus({ check: true, fresh: true })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(urls[0], "/admin/version/api")
  assert.equal(urls[1], "/admin/version/api?check=1")
  assert.equal(urls[2], "/admin/version/api?check=1&fresh=1")
})

test("/healthz 返回 version 与 revision", async (t) => {
  const app = await startTestApp({ adminKey: "test-admin-key", gatewayEnabled: false })
  t.onTestFinished(() => app.close())
  const response = await fetch(`${app.origin}/healthz`, { headers: JSON_ACCEPT })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(typeof body.version, "string")
  assert.ok(body.version.length > 0)
  assert.ok(body.revision === null || typeof body.revision === "string")
})

test("/admin/version/api：未登录 401、非 GET 405、默认不联网", async (t) => {
  const app = await startTestApp({ adminKey: "test-admin-key", gatewayEnabled: false })
  t.onTestFinished(() => app.close())

  const anonymous = await fetch(`${app.origin}/admin/version/api`, { headers: JSON_ACCEPT })
  assert.equal(anonymous.status, 401)

  const login = await fetch(`${app.origin}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...JSON_ACCEPT },
    body: JSON.stringify({ key: "test-admin-key" }),
  })
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]

  const posted = await fetch(`${app.origin}/admin/version/api`, {
    method: "POST",
    headers: { ...JSON_ACCEPT, cookie },
  })
  assert.equal(posted.status, 405)
  assert.deepEqual(await posted.json(), { error: "Method Not Allowed" })

  const idle = await fetch(`${app.origin}/admin/version/api`, { headers: { ...JSON_ACCEPT, cookie } })
  assert.equal(idle.status, 200)
  const body = await idle.json()
  assert.equal(body.latest, null)
  assert.equal(body.checkedAt, null)
  assert.equal(body.checkStatus, "idle")
  assert.equal(body.checkError, null)
  assert.equal(body.hasUpdate, false)
})

test("check=1：成功后缓存 30 分钟、并发 single-flight 去重、fresh=1 绕过缓存", async (t) => {
  const dir = makeRepo({ version: "1.0.0" })
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  let calls = 0
  const payload = JSON.stringify({
    tag_name: "v2.0.0",
    name: "release",
    published_at: "2024-05-05T00:00:00Z",
    html_url: "https://github.com/zhuweiyou/codearts2api/releases/tag/v2.0.0",
    body: "## 变更\n- 修复",
  })
  const service = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return new Response(payload, { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch,
  })

  const [a, b] = await Promise.all([service.getStatus({ check: true }), service.getStatus({ check: true })])
  assert.equal(calls, 1, "并发检查只应发一次请求")
  assert.equal(a.latest?.version, "2.0.0")
  assert.equal(b.latest?.version, "2.0.0")
  assert.equal(a.hasUpdate, true)
  assert.equal(a.checkStatus, "ok")
  assert.ok(a.checkedAt)

  await service.getStatus({ check: true })
  assert.equal(calls, 1, "未过期时命中缓存")

  await service.getStatus({ check: true, fresh: true })
  assert.equal(calls, 2, "fresh=1 必须绕过缓存")
})

test("TTL 边界：成功缓存 30 分钟、错误缓存 2 分钟", async (t) => {
  const dir = makeRepo({ version: "1.0.0" })
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  let clock = 1_700_000_000_000
  let calls = 0
  let mode: "ok" | "error" = "ok"
  const service = createVersionService({
    cwd: dir,
    env: {},
    now: () => clock,
    fetchImpl: (async () => {
      calls += 1
      if (mode === "ok") {
        return new Response(JSON.stringify({ tag_name: "v2.0.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("rate limited", { status: 429 })
    }) as unknown as typeof fetch,
  })

  await service.getStatus({ check: true })
  assert.equal(calls, 1)

  clock += 30 * 60 * 1000 - 1
  await service.getStatus({ check: true })
  assert.equal(calls, 1)

  clock += 1
  mode = "error"
  const errStatus = await service.getStatus({ check: true })
  assert.equal(calls, 2)
  assert.equal(errStatus.checkStatus, "error")

  clock += 2 * 60 * 1000 - 1
  await service.getStatus({ check: true })
  assert.equal(calls, 2)

  clock += 1
  mode = "ok"
  const recovered = await service.getStatus({ check: true })
  assert.equal(calls, 3)
  assert.equal(recovered.checkStatus, "ok")
})

test("draft / prerelease 忽略、非法 html_url 剔除、notes 超 16k 截断", async (t) => {
  const dir = makeRepo({ version: "1.0.0" })
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const draftService = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () =>
      new Response(JSON.stringify({ tag_name: "v2.0.0", draft: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  })
  const draftStatus = await draftService.getStatus({ check: true })
  assert.equal(draftStatus.latest, null)
  assert.equal(draftStatus.hasUpdate, false)
  assert.equal(draftStatus.checkStatus, "ok")

  const preService = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () =>
      new Response(JSON.stringify({ tag_name: "v2.0.0", prerelease: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  })
  assert.equal((await preService.getStatus({ check: true })).latest, null)

  const longNotes = "x".repeat(17_000)
  for (const badUrl of ["https://evil.example.com/x", "https://github.com.evil.example/x", "javascript:alert(1)"]) {
    const evilService = createVersionService({
      cwd: dir,
      env: {},
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: "v2.0.0",
            html_url: badUrl,
            body: longNotes,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    })
    const evilStatus = await evilService.getStatus({ check: true })
    assert.equal(evilStatus.latest?.htmlUrl, "")
    assert.equal(evilStatus.latest?.notes.length, 16_000)
  }
})

test("网络失败 / 403 降级：返回 checkStatus=error 并保留上次成功的 latest", async (t) => {
  const dir = makeRepo({ version: "1.0.0" })
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  let calls = 0
  const service = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () => {
      calls += 1
      if (calls === 1) {
        return new Response(JSON.stringify({ tag_name: "v2.0.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("forbidden", { status: 403 })
    }) as unknown as typeof fetch,
  })

  const ok = await service.getStatus({ check: true })
  assert.equal(ok.checkStatus, "ok")
  assert.equal(ok.latest?.version, "2.0.0")

  const failed = await service.getStatus({ check: true, fresh: true })
  assert.equal(failed.checkStatus, "error")
  assert.ok(failed.checkError && failed.checkError.length > 0)
  assert.equal(failed.latest?.version, "2.0.0", "失败时保留上次成功的 latest")

  const offline = createVersionService({
    cwd: dir,
    env: {},
    fetchImpl: (async () => {
      throw new Error("network down")
    }) as unknown as typeof fetch,
  })
  const offlineStatus = await offline.getStatus({ check: true })
  assert.equal(offlineStatus.checkStatus, "error")
  assert.equal(offlineStatus.latest, null)
})

test("代理优先级：面板 networkPanel.global > 环境变量；direct 阻断回落；noProxy 命中跳过", async () => {
  const home = mkdtempSync(join(tmpdir(), "c2a-version-home-"))
  try {
    const panelDir = join(home, "jet-hub")
    mkdirSync(panelDir, { recursive: true })
    writeFileSync(
      join(panelDir, "state.json"),
      JSON.stringify({ networkPanel: { global: "http://panel-proxy.example:8080", noProxy: ["example.org"] } }),
      "utf8",
    )

    const panel = resolveProxyDecision(home, { HTTPS_PROXY: "http://env-proxy.example:3128" }, "api.github.com")
    assert.equal(panel.proxyUrl, "http://panel-proxy.example:8080")
    assert.equal(panel.forcedDirect, false)

    const bypassed = resolveProxyDecision(home, {}, "api.example.org")
    assert.equal(bypassed.proxyUrl, null)

    const fromEnv = resolveProxyDecision(undefined, { HTTPS_PROXY: "http://env-proxy.example:3128" }, "api.github.com")
    assert.equal(fromEnv.proxyUrl, "http://env-proxy.example:3128")

    writeFileSync(join(panelDir, "state.json"), JSON.stringify({ networkPanel: { global: "direct" } }), "utf8")
    const direct = resolveProxyDecision(home, { HTTPS_PROXY: "http://env-proxy.example:3128" }, "api.github.com")
    assert.equal(direct.proxyUrl, null)
    assert.equal(direct.forcedDirect, true)

    writeFileSync(join(panelDir, "state.json"), JSON.stringify({ networkPanel: { global: "inherit" } }), "utf8")
    const inherit = resolveProxyDecision(home, { HTTPS_PROXY: "http://env-proxy.example:3128" }, "api.github.com")
    assert.equal(inherit.proxyUrl, "http://env-proxy.example:3128")

    const envNoProxy = resolveProxyDecision(
      undefined,
      { HTTPS_PROXY: "http://env-proxy.example:3128", NO_PROXY: "api.github.com" },
      "api.github.com",
    )
    assert.equal(envNoProxy.proxyUrl, null)

    const lowerCase = resolveProxyDecision(undefined, { https_proxy: "http://lower.example:3128" }, "api.github.com")
    assert.equal(lowerCase.proxyUrl, "http://lower.example:3128")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("代理不可用时错误文本里的密码被脱敏", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-version-proxy-"))
  const dir = makeRepo({ version: "1.0.0" })
  t.onTestFinished(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  const panelDir = join(home, "jet-hub")
  mkdirSync(panelDir, { recursive: true })
  writeFileSync(
    join(panelDir, "state.json"),
    JSON.stringify({ networkPanel: { global: "http://alice:s3cr3t@127.0.0.1:45999" } }),
    "utf8",
  )
  const service = createVersionService({
    home,
    cwd: dir,
    env: {},
    releaseUrl: "https://api.github.com/repos/zhuweiyou/codearts2api/releases/latest",
  })
  const status: VersionStatus = await service.getStatus({ check: true })
  assert.equal(status.checkStatus, "error")
  assert.ok(status.checkError)
  assert.doesNotMatch(status.checkError, /s3cr3t/)
})
