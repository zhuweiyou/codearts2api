import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createAutoDisable502Service, isHttp502Error } from "../src/modules/auto-disable/auto-disable-502.service.ts"
import { createCreditsCacheService } from "../src/modules/credits-cache/credits-cache.service.ts"
import { createRaccoonProxyPoolService } from "../src/modules/raccoon-proxy/raccoon-proxy.service.ts"

test("isHttp502Error 精准匹配 502 错误且不误判普通数字", () => {
  assert.equal(isHttp502Error("HTTP 502 Bad Gateway"), true)
  assert.equal(isHttp502Error("502 Bad Gateway"), true)
  assert.equal(isHttp502Error("上游返回 502"), true)
  assert.equal(isHttp502Error("status: 502"), true)
  assert.equal(isHttp502Error("code=502"), true)

  assert.equal(isHttp502Error("HTTP 401 Unauthorized"), false)
  assert.equal(isHttp502Error("剩余积分 502"), false)
  assert.equal(isHttp502Error("端口 15020 连接失败"), false)
  assert.equal(isHttp502Error("fetch failed"), false)
})

test("积分查询返回 502 时自动禁用对应账号，非 502 错误不禁用", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-disable-502-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-502", provider: "raccoon", enabled: true },
        { id: "acc-401", provider: "raccoon", enabled: true },
        { id: "acc-off", provider: "raccoon", enabled: false },
      ],
    }),
    "utf8",
  )

  const disabledIds: string[] = []
  const autoDisable = createAutoDisable502Service({
    home,
    disableAccount: async (accountId) => {
      disabledIds.push(accountId)
    },
  })

  const cache = createCreditsCacheService({
    home,
    onHttp502Account: ({ provider, accountId, error }) =>
      autoDisable.disableAccountOn502({ provider, accountId, reason: error }),
  })

  await cache.query({ provider: "raccoon", force: true }, async () => ({
    accounts: [
      { accountId: "acc-502", balance: null, error: "HTTP 502 Bad Gateway" },
      { accountId: "acc-401", balance: null, error: "HTTP 401 Unauthorized" },
      { accountId: "acc-off", balance: null, error: "HTTP 502 Bad Gateway" },
    ],
  }))

  // 仅启用中的 acc-502 被禁用；401 不禁用；已停用的 acc-off 不重复禁用
  assert.deepEqual(disabledIds, ["acc-502"])
})

test("Raccoon 真实请求返回 HTTP 502 时按 Bearer token 反查并自动禁用对应账号", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-502-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "rac-1", provider: "raccoon", enabled: true, credentialRef: "RACCOON_1" },
        { id: "rac-2", provider: "raccoon", enabled: true, credentialRef: "RACCOON_2" },
      ],
    }),
    "utf8",
  )

  const disabledIds: string[] = []
  const autoDisable = createAutoDisable502Service({
    home,
    resolveCredential: async (ref) => {
      if (ref === "RACCOON_1") return JSON.stringify({ access_token: "tok-bad-502" })
      if (ref === "RACCOON_2") return JSON.stringify({ access_token: "tok-good-200" })
      return undefined
    },
    disableAccount: async (accountId) => {
      disabledIds.push(accountId)
    },
  })

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization")
    if (auth === "Bearer tok-bad-502") return new Response("bad gateway", { status: 502 })
    return new Response("{}", { status: 200 })
  }) as typeof fetch

  const pool = createRaccoonProxyPoolService({
    home,
    onRaccoonHttp502: (info) => autoDisable.disableRaccoonByTokenOn502(info),
  })
  await pool.load()
  const restore = pool.installGlobalFetchHook()
  t.onTestFinished(() => {
    restore()
    globalThis.fetch = originalFetch
  })

  // 代理池未启用时，直连请求返回 502 同样会触发自动禁用
  const badRes = await globalThis.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer tok-bad-502" },
  })
  assert.equal(badRes.status, 502)

  // 正常 200 请求不触发禁用
  const okRes = await globalThis.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer tok-good-200" },
  })
  assert.equal(okRes.status, 200)

  // 等待异步禁用回调落地
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(disabledIds, ["rac-1"])
})

test("支持配置连续 502 阈值与关闭开关", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-502-threshold-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({ accounts: [{ id: "acc-t", provider: "raccoon", enabled: true }] }),
    "utf8",
  )

  const disabledIds: string[] = []
  const withThreshold = createAutoDisable502Service({
    home,
    threshold: 2,
    disableAccount: async (id) => {
      disabledIds.push(id)
    },
  })

  // 第 1 次 502 不触发；成功请求清空计数后，下一次仍按第 1 次计
  assert.equal(await withThreshold.disableAccountOn502({ accountId: "acc-t", reason: "HTTP 502" }), false)
  assert.deepEqual(disabledIds, [])
  withThreshold.resetAccountCounter("acc-t")
  assert.equal(await withThreshold.disableAccountOn502({ accountId: "acc-t", reason: "HTTP 502" }), false)
  assert.deepEqual(disabledIds, [])
  assert.equal(await withThreshold.disableAccountOn502({ accountId: "acc-t", reason: "HTTP 502" }), true)
  assert.deepEqual(disabledIds, ["acc-t"])

  // 关闭开关后不再禁用
  disabledIds.length = 0
  const off = createAutoDisable502Service({
    home,
    enabled: false,
    disableAccount: async (id) => {
      disabledIds.push(id)
    },
  })
  assert.equal(await off.disableAccountOn502({ accountId: "acc-t", reason: "HTTP 502" }), false)
  assert.deepEqual(disabledIds, [])
})
