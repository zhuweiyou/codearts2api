import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { createModelsService } from "../src/modules/models/models.service.ts"
import { startTestApp } from "./helpers"

test("旧版 models POST action 协议仍可用（迁移兼容）", async (t) => {
  const app = await startTestApp()
  t.onTestFinished(() => app.close())

  const headers = { authorization: `Bearer ${app.adminKey}`, "content-type": "application/json" }
  const listed = await fetch(`${app.origin}/admin/models/api`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "list", provider: "opencode" }),
  })
  assert.equal(listed.status, 200)
  const listBody = await listed.json()
  assert.equal(listBody.provider, "opencode")
  assert.ok(Array.isArray(listBody.models))

  const status = await fetch(`${app.origin}/admin/models/api`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "status", providers: ["opencode"] }),
  })
  assert.equal(status.status, 200)
  assert.ok((await status.json()).statuses)
})

test("modelsService.overview 对聚合渠道不查 account.list，并汇总各模型参与渠道数", async () => {
  const calls: string[] = []
  const service = createModelsService({
    rpc: async (method) => {
      calls.push(method)
      if (method === "model.list") {
        return {
          models: [
            { id: "auto", name: "Auto（聚合 · 跨渠道）" },
            { id: "minimax-m4", name: "minimax-m4" },
          ],
        }
      }
      if (method === "aggregate.catalog") {
        return {
          models: [
            {
              canonicalId: "minimax-m4",
              candidates: [
                { provider: "buddy", realId: "minimax-m4", state: "allowed" },
                { provider: "trae", realId: "minimax-m4", state: "allowed" },
                { provider: "qiniu", realId: "minimax/minimax-m4", state: "default-rejected" },
              ],
            },
            {
              canonicalId: "glm-5-3",
              candidates: [
                { provider: "buddy", realId: "glm-5.3", state: "allowed" },
                { provider: "codearts", realId: "glm-5.3", state: "rejected" },
              ],
            },
          ],
        }
      }
      if (method === "provider.status") return { statuses: { aggregate: { enabled: true } } }
      throw new Error(`unexpected rpc: ${method}`)
    },
  })

  const overview = await service.overview("aggregate")
  assert.equal(overview.isAggregate, true)
  assert.equal(overview.accountsError, null)
  assert.equal(calls.includes("account.list"), false)
  assert.equal(calls.includes("aggregate.catalog"), true)

  const autoRow = overview.models.find((m: any) => m.id === "auto") as any
  const m4Row = overview.models.find((m: any) => m.id === "minimax-m4") as any
  assert.equal(autoRow.activeChannels, 2)
  assert.equal(autoRow.totalChannels, 4)
  assert.equal(m4Row.activeChannels, 2)
  assert.equal(m4Row.totalChannels, 3)
})

test("modelsService.overview 在 aggregate.catalog 失败时优雅降级，不报账号列表错误", async () => {
  const service = createModelsService({
    rpc: async (method) => {
      if (method === "model.list") return { models: [{ id: "auto", name: "Auto" }] }
      if (method === "aggregate.catalog") throw new Error("unavailable")
      if (method === "provider.status") return { statuses: {} }
      return {}
    },
  })

  const overview = await service.overview("aggregate")
  assert.equal(overview.isAggregate, true)
  assert.equal(overview.accountsError, null)
  assert.equal(overview.models.length, 1)
  assert.equal((overview.models[0] as any).totalChannels, undefined)
})

test("modelsService.overview 同渠道多候选按 provider 去重，全拒绝模型标为 unavailable 且不计入 usable", async () => {
  const service = createModelsService({
    rpc: async (method) => {
      if (method === "model.list") {
        return {
          models: [
            { id: "auto", name: "Auto（聚合 · 跨渠道）" },
            { id: "dup-one-allowed", name: "dup-one-allowed" },
            { id: "dup-mixed", name: "dup-mixed" },
            { id: "all-rejected", name: "all-rejected" },
            { id: "off-and-rejected", name: "off-and-rejected", disabled: true },
          ],
        }
      }
      if (method === "aggregate.catalog") {
        return {
          models: [
            {
              canonicalId: "dup-one-allowed",
              candidates: [
                { provider: "p1", realId: "a", state: "allowed" },
                { provider: "p1", realId: "b", state: "allowed" },
                { provider: "p2", realId: "c", state: "rejected" },
              ],
            },
            {
              canonicalId: "dup-mixed",
              candidates: [
                { provider: "p1", realId: "a", state: "allowed" },
                { provider: "p1", realId: "b", state: "rejected" },
                { provider: "p2", realId: "c", state: "allowed" },
              ],
            },
            {
              canonicalId: "all-rejected",
              candidates: [
                { provider: "p1", realId: "a", state: "rejected" },
                { provider: "p2", realId: "b", state: "default-rejected" },
              ],
            },
            {
              canonicalId: "off-and-rejected",
              candidates: [{ provider: "p1", realId: "a", state: "rejected" }],
            },
          ],
        }
      }
      if (method === "provider.status") return { statuses: { aggregate: { enabled: true } } }
      return {}
    },
  })

  const overview = await service.overview("aggregate")
  const byId = new Map((overview.models as any[]).map((m) => [m.id, m]))

  assert.equal(byId.get("dup-one-allowed").activeChannels, 1)
  assert.equal(byId.get("dup-one-allowed").totalChannels, 2)
  assert.equal(byId.get("dup-one-allowed").state, "ok")

  assert.equal(byId.get("dup-mixed").activeChannels, 2)
  assert.equal(byId.get("dup-mixed").totalChannels, 2)
  assert.equal(byId.get("dup-mixed").state, "ok")

  assert.equal(byId.get("all-rejected").activeChannels, 0)
  assert.equal(byId.get("all-rejected").totalChannels, 2)
  assert.equal(byId.get("all-rejected").state, "unavailable")

  assert.equal(byId.get("off-and-rejected").activeChannels, 0)
  assert.equal(byId.get("off-and-rejected").state, "off")

  assert.equal(byId.get("auto").activeChannels, 2)
  assert.equal(byId.get("auto").totalChannels, 2)
  assert.equal(overview.counts.usable, 3)
  assert.equal(overview.counts.unavailable, 1)
  assert.equal(overview.counts.off, 1)
})

test("modelsService.overview 目录所有候选全被拒绝时 auto 也标为 unavailable", async () => {
  const service = createModelsService({
    rpc: async (method) => {
      if (method === "model.list") {
        return {
          models: [
            { id: "auto", name: "Auto（聚合 · 跨渠道）" },
            { id: "m1", name: "m1" },
          ],
        }
      }
      if (method === "aggregate.catalog") {
        return {
          models: [
            {
              canonicalId: "m1",
              candidates: [
                { provider: "p1", realId: "m1", state: "rejected" },
                { provider: "p2", realId: "m1", state: "default-rejected" },
              ],
            },
          ],
        }
      }
      if (method === "provider.status") return { statuses: { aggregate: { enabled: true } } }
      return {}
    },
  })

  const overview = await service.overview("aggregate")
  const byId = new Map((overview.models as any[]).map((m) => [m.id, m]))
  assert.equal(byId.get("auto").activeChannels, 0)
  assert.equal(byId.get("auto").totalChannels, 2)
  assert.equal(byId.get("auto").state, "unavailable")
  assert.equal(byId.get("m1").state, "unavailable")
  assert.equal(overview.counts.usable, 0)
  assert.equal(overview.counts.unavailable, 2)
})

test("配额和会员按已启用账号合并，与冷却去重，不影响手动开关", async () => {
  const resetAt = Date.now() + 60000
  const quota = { accountId: "a", reason: "quota", resetAt }
  const member = { accountId: "b", reason: "membership" }
  const service = createModelsService({
    rpc: async (method) => {
      if (method === "model.list")
        return {
          models: [
            { id: "all", accountRestrictions: [quota, member] },
            { id: "partial", accountRestrictions: [quota] },
            { id: "pro", accountRestrictions: [member, { ...member, accountId: "a" }] },
            { id: "off", accountRestrictions: [quota, member], disabled: true },
            { id: "old", accountRestrictions: [{ ...quota, accountId: "c" }] },
          ],
        }
      if (method === "account.list")
        return {
          accounts: [
            { id: "a", modelRateLimits: { all: resetAt + 100, partial: resetAt - 100 } },
            { id: "b" },
            { id: "c", enabled: false },
          ],
        }
      return {}
    },
  })
  const result = await service.overview("today")
  const rows = result.models as any[]
  assert.deepEqual(
    rows.map((m) => [m.state, m.usableAccounts, m.nextResetAt]),
    [
      ["restricted", 0, null],
      ["partial", 1, resetAt],
      ["restricted", 0, null],
      ["off", 0, null],
      ["ok", 2, null],
    ],
  )
  assert.equal(rows[0].restriction, "membership")
  assert.equal(rows[2].restriction, "membership")
  assert.equal(result.counts.restricted, 2)
  assert.equal(result.counts.partialRestricted, 1)
  assert.equal(result.counts.partialLimited, 0)
  assert.equal(result.counts.usable, 2)
})

test("混合限制在全部和部分受限时使用同一时间规则，目录读取失败单独提示", async () => {
  const resetAt = Date.now() + 60000
  const quota = { accountId: 1, reason: "quota", resetAt }
  const member = { accountId: "2", reason: "membership" }
  const unavailable = { accountId: "1", reason: "unavailable" }
  const failed = { accountId: "2", reason: "catalog-failed" }
  for (const partial of [false, true]) {
    const service = createModelsService({
      rpc: async (method) => {
        if (method === "model.list")
          return {
            models: [
              { id: "both", accountRestrictions: [quota, member] },
              { id: "missing", accountRestrictions: [member, unavailable] },
              { id: "failed", accountRestrictions: [failed, quota] },
              { id: "cooldown", accountRestrictions: [member] },
              { id: "timed", accountRestrictions: [quota] },
              { id: "legacy" },
            ],
          }
        if (method === "account.list")
          return {
            accounts: [
              { id: "1", modelRateLimits: { cooldown: resetAt, timed: resetAt + 100, legacy: resetAt } },
              { id: 2, modelRateLimits: { timed: resetAt + 200 } },
              ...(partial ? [{ id: "3" }] : []),
            ],
          }
        return {}
      },
    })
    const { models, counts } = await service.overview("todayintl")
    const state = partial ? "partial" : "restricted"
    assert.deepEqual(
      models.map((m: any) => [m.state, m.restriction, m.nextResetAt]),
      [
        [state, "membership", null],
        [state, "unavailable", null],
        [state, "catalog-failed", null],
        [state, "membership", null],
        [state, "quota", resetAt + 100],
        ["partial", undefined, resetAt],
      ],
    )
    assert.equal(counts.partialRestricted, partial ? 5 : 0)
    assert.equal(counts.partialLimited, 1)
    assert.equal(counts.usable, partial ? 6 : 1)
  }
})

test("只有手动刷新请求重拉目录，旧版上游降级为读取列表", async () => {
  const calls: any[] = []
  const service = createModelsService({
    rpc: async (method, payload) => {
      if (method !== "model.list") return {}
      calls.push(payload)
      return {
        models: [{ id: "m" }],
        ...(payload?.force && payload.provider === "trae" ? { refreshMode: "catalog" } : {}),
      }
    },
  })
  assert.equal("refreshMode" in (await service.overview("trae")), false)
  assert.equal((await service.overview("trae", true)).refreshMode, "catalog")
  assert.equal((await service.overview("today", true)).refreshMode, "list")
  assert.deepEqual(calls, [{ provider: "trae" }, { provider: "trae", force: true }, { provider: "today", force: true }])
})

test("手动刷新通过受保护的 POST 端点返回完整状态", async (t) => {
  const app = await startTestApp()
  t.onTestFinished(() => app.close())
  const path = `${app.origin}/admin/models/api/opencode/refresh`
  assert.equal((await fetch(path, { method: "POST" })).status, 401)
  const res = await fetch(path, { method: "POST", headers: { authorization: `Bearer ${app.adminKey}` } })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.provider, "opencode")
  assert.ok(Array.isArray(body.models))
  assert.equal(body.refreshMode, "list")
})
