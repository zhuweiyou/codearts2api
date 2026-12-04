import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createCreditsCacheService } from "../src/modules/credits-cache/credits-cache.service.ts"
import { createRaccoonBalanceThrottle } from "../src/modules/raccoon-proxy/raccoon-balance-throttle.ts"

function sampleBalance(total: number) {
  return {
    total,
    packages: [{ name: "奖励积分", unit: "积分", remaining: total, total, used: 0, active: true }],
    expiredTotal: 0,
  }
}

test("积分缓存：TTL 内不重复打上游，失败时回退上次缓存并附带 staleError", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-credits-cache-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  let clock = 10_000
  let upstreamCalls = 0
  let mode: "ok" | "row-error" | "throw" | "recovered" = "ok"

  const cache = createCreditsCacheService({
    home,
    ttlMs: 60_000,
    now: () => clock,
  })

  const fetchUpstream = async () => {
    upstreamCalls += 1
    if (mode === "throw") throw new Error("network timeout")
    if (mode === "row-error") {
      return {
        accounts: [
          { accountId: "acc-1", nickname: "商汤1号", balance: null, error: "HTTP 502 Bad Gateway" },
          { accountId: "acc-2", nickname: "商汤2号", balance: null, error: "从未成功过的账号" },
        ],
        fromCache: true,
      }
    }
    if (mode === "recovered") {
      return {
        accounts: [
          { accountId: "acc-1", nickname: "商汤1号", balance: sampleBalance(2750) },
          { accountId: "acc-2", nickname: "商汤2号", balance: sampleBalance(500) },
        ],
      }
    }
    return {
      accounts: [{ accountId: "acc-1", nickname: "商汤1号", balance: sampleBalance(3000) }],
      fromCache: true,
    }
  }

  // 1) 首次查询：命中上游并缓存，返回 fromCache: false 阻止前端 2.5s 后二次强刷
  const r1 = await cache.query({ provider: "raccoon" }, fetchUpstream)
  assert.equal(upstreamCalls, 1)
  assert.equal(r1.fromCache, false)
  assert.equal(r1.accounts[0].balance.total, 3000)
  assert.equal(r1.accounts[0].staleError, undefined)

  // 2) TTL 内再次查询：直接命中缓存，不打上游
  clock += 20_000
  const r2 = await cache.query({ provider: "raccoon" }, fetchUpstream)
  assert.equal(upstreamCalls, 1)
  assert.equal(r2.accounts[0].balance.total, 3000)

  // 3) 强制刷新但上游单账号返回失败：有缓存的 acc-1 回退显示 3000 + staleError（无 error），无缓存的 acc-2 如实报错
  mode = "row-error"
  clock += 5_000
  const r3 = await cache.query({ provider: "raccoon", force: true }, fetchUpstream)
  assert.equal(upstreamCalls, 2)
  assert.equal(r3.accounts[0].balance.total, 3000)
  assert.equal(r3.accounts[0].error, undefined)
  assert.equal(r3.accounts[0].staleError, "HTTP 502 Bad Gateway")
  assert.equal(r3.accounts[0].fromStaleCache, true)
  assert.equal(r3.accounts[1].balance, null)
  assert.equal(r3.accounts[1].error, "从未成功过的账号")

  // 4) 整个上游 RPC 抛错时，仍回退显示上次缓存的积分数量 + staleError
  mode = "throw"
  clock += 70_000
  const r4 = await cache.query({ provider: "raccoon" }, fetchUpstream)
  assert.equal(upstreamCalls, 3)
  assert.equal(r4.accounts[0].balance.total, 3000)
  assert.equal(r4.accounts[0].error, undefined)
  assert.equal(r4.accounts[0].staleError, "network timeout")

  // 5) 重启后新实例从磁盘读取，依然能命中上次缓存并在失败时回退
  const restarted = createCreditsCacheService({ home, ttlMs: 60_000, now: () => clock + 120_000 })
  const r5 = await restarted.query({ provider: "raccoon" }, fetchUpstream)
  assert.equal(r5.accounts[0].balance.total, 3000)
  assert.equal(r5.accounts[0].staleError, "network timeout")

  // 6) 上游恢复后强制刷新：更新积分并清除 staleError
  mode = "recovered"
  const r6 = await restarted.query({ provider: "raccoon", force: true }, fetchUpstream)
  assert.equal(r6.accounts[0].balance.total, 2750)
  assert.equal(r6.accounts[0].staleError, undefined)
  assert.equal(r6.accounts[0].fromStaleCache, undefined)
})

test("积分缓存：带 accountIds 的子集查询不会污染后续全量查询", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-credits-subset-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  let upstreamCalls = 0
  const cache = createCreditsCacheService({ home, ttlMs: 60_000 })

  const fetchUpstream = async (payload: any) => {
    upstreamCalls += 1
    if (Array.isArray(payload?.accountIds)) {
      return {
        accounts: [{ accountId: "acc-1", nickname: "1号", balance: sampleBalance(100) }],
      }
    }
    return {
      accounts: [
        { accountId: "acc-1", nickname: "1号", balance: sampleBalance(100) },
        { accountId: "acc-2", nickname: "2号", balance: sampleBalance(200) },
      ],
    }
  }

  // 先做一次子集查询
  const sub = await cache.query({ provider: "raccoon", accountIds: ["acc-1"] }, fetchUpstream)
  assert.equal(upstreamCalls, 1)
  assert.equal(sub.accounts.length, 1)

  // 再做全量查询：不能直接命中上面的不完整子集，必须回源拿到全部账号
  const full = await cache.query({ provider: "raccoon" }, fetchUpstream)
  assert.equal(upstreamCalls, 2)
  assert.equal(full.accounts.length, 2)

  // 全量查询完成后，再次全量查询即可命中缓存
  const fullCached = await cache.query({ provider: "raccoon" }, fetchUpstream)
  assert.equal(upstreamCalls, 2)
  assert.equal(fullCached.accounts.length, 2)
})

test("Raccoon 余额端点 HTTP 级 10 分钟节流：拦截上游后台频繁刷新，手动刷新可穿透", async () => {
  let clock = 100_000
  let hits = 0
  let nextPoints = 3000
  let failNext = false

  const throttle = createRaccoonBalanceThrottle({
    ttlMs: 10 * 60_000,
    failureTtlMs: 5 * 60_000,
    now: () => clock,
  })

  const url = "https://xiaohuanxiong.com/api/web/points/v1/balance"
  const initA: RequestInit = { method: "GET", headers: { Authorization: "Bearer tok-A" } }
  const initB: RequestInit = { method: "GET", headers: { Authorization: "Bearer tok-B" } }

  const doFetch = async () => {
    hits += 1
    if (failNext) {
      return new Response(JSON.stringify({ code: 502, message: "bad gateway" }), { status: 502 })
    }
    return new Response(JSON.stringify({ code: 0, data: { available_points: nextPoints } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }

  // 1) 首次查询命中上游
  const r1 = await throttle.handle(url, initA, doFetch)
  assert.equal(hits, 1)
  assert.equal((await r1.json()).data.available_points, 3000)

  // 2) 2 分钟后（模拟上游后台 60s/120s 巡检）：直接命中 10 分钟缓存，零上游请求
  clock += 2 * 60_000
  nextPoints = 9999
  const r2 = await throttle.handle(url, initA, doFetch)
  assert.equal(hits, 1)
  assert.equal((await r2.json()).data.available_points, 3000)

  // 3) 不同账号 token 独立缓存，互不干扰
  const rB = await throttle.handle(url, initB, doFetch)
  assert.equal(hits, 2)
  assert.equal((await rB.json()).data.available_points, 9999)

  // 4) 手动刷新（runWithBypass）穿透缓存拿到最新积分并更新缓存
  nextPoints = 2800
  const rBypass = await throttle.runWithBypass(() => throttle.handle(url, initA, doFetch))
  assert.equal(hits, 3)
  assert.equal((await rBypass.json()).data.available_points, 2800)

  // 5) 超过 10 分钟后自动回源；若失败则进入 5 分钟失败冷却，避免 60s 反复重试
  clock += 10 * 60_000 + 1
  failNext = true
  const rFail1 = await throttle.handle(url, initA, doFetch)
  assert.equal(hits, 4)
  assert.equal(rFail1.status, 502)

  clock += 60_000
  const rFail2 = await throttle.handle(url, initA, doFetch)
  assert.equal(hits, 4, "失败冷却期内不应重复打上游")
  assert.equal(rFail2.status, 502)
})

test("积分缓存：invalidateProvider 会持久化，重启后不会命中旧全量缓存", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-credits-invalidate-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  let upstreamCalls = 0
  const first = createCreditsCacheService({ home, ttlMs: 60_000 })
  await first.query({ provider: "raccoon" }, async () => {
    upstreamCalls += 1
    return { accounts: [{ accountId: "acc-1", balance: sampleBalance(100) }] }
  })
  assert.equal(upstreamCalls, 1)

  first.invalidateProvider("raccoon")
  await new Promise((resolve) => setTimeout(resolve, 25))

  const restarted = createCreditsCacheService({ home, ttlMs: 60_000 })
  const result = await restarted.query({ provider: "raccoon" }, async () => {
    upstreamCalls += 1
    return {
      accounts: [
        { accountId: "acc-1", balance: sampleBalance(100) },
        { accountId: "acc-2", balance: sampleBalance(200) },
      ],
    }
  })
  assert.equal(upstreamCalls, 2)
  assert.equal(result.accounts.length, 2)
})

test("Raccoon 余额节流：结构不完整的 200 响应不缓存为成功", async () => {
  let clock = 100_000
  let hits = 0
  let valid = false
  const throttle = createRaccoonBalanceThrottle({
    ttlMs: 10 * 60_000,
    failureTtlMs: 5 * 60_000,
    now: () => clock,
  })
  const url = "https://xiaohuanxiong.com/api/web/points/v1/balance"
  const init: RequestInit = { method: "GET", headers: { Authorization: "Bearer tok-malformed" } }
  const doFetch = async () => {
    hits += 1
    return new Response(JSON.stringify(valid ? { code: 0, data: { available_points: 123 } } : { code: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }

  const malformed = await throttle.handle(url, init, doFetch)
  assert.equal((await malformed.json()).code, 0)
  assert.equal(hits, 1)

  // 不完整响应走失败冷却，超过 5 分钟后应重新请求上游
  clock += 5 * 60_000 + 1
  valid = true
  const recovered = await throttle.handle(url, init, doFetch)
  assert.equal(hits, 2)
  assert.equal((await recovered.json()).data.available_points, 123)
})
