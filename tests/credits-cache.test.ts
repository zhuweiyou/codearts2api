import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createCreditsCacheService } from "../src/modules/credits-cache/credits-cache.service.ts"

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
