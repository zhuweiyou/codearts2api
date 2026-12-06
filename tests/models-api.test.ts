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
