import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { filterGatewayModels, readModelVisibility } from "../src/modules/gateway/gateway.service.ts"

function catalog(...ids: string[]) {
  return { object: "list", data: ids.map((id) => ({ id, object: "model" })) }
}

test("模型可见性 RPC 只请求渠道 id 并接收布尔状态", async () => {
  let requestBody: any
  const host = {
    routes: new Map([
      [
        "/api/jet-hub",
        {
          fetch: async (request: Request) => {
            requestBody = JSON.parse(String(await request.text()))
            return Response.json({ result: { value: { visibility: [{ provider: "codearts", visible: false }] } } })
          },
        },
      ],
    ]),
  }
  const visibility = await readModelVisibility(host, ["codearts", "codearts"])
  assert.deepEqual(visibility, new Map([["codearts", false]]))
  assert.deepEqual(requestBody.payload, { method: "gateway.modelVisibility", payload: { providers: ["codearts"] } })
  assert.doesNotMatch(JSON.stringify(requestBody), /credential|apiKey|accountId/i)
})

test("可见性 RPC 失败时返回 null", async () => {
  const host = {
    routes: new Map([
      [
        "/api/jet-hub",
        {
          fetch: async () =>
            Response.json({ result: { value: { visibility: [{ provider: "codearts", visible: "no" }] } } }),
        },
      ],
    ]),
  }
  assert.equal(await readModelVisibility(host, ["codearts"]), null)
  assert.equal(await readModelVisibility({ routes: new Map() }, ["codearts"]), null)
})

test("没有启用账号的渠道不进入 /v1/models", () => {
  const visibility = new Map([
    ["codearts", false],
    ["buddy", true],
    ["workbuddy", true],
    ["trae", false],
  ])
  assert.deepEqual(
    filterGatewayModels(catalog("codearts/glm-5", "buddy/gpt-6", "workbuddy/claude", "trae/foo"), visibility),
    catalog("buddy/gpt-6", "workbuddy/claude"),
  )
})

test("全部账号停用时渠道隐藏，重新启用后恢复", () => {
  const models = catalog("codearts/glm-5")
  assert.deepEqual(filterGatewayModels(models, new Map([["codearts", false]])), catalog())
  assert.deepEqual(filterGatewayModels(models, new Map([["codearts", true]])), models)
})

test("有账号但模型全部限流时仍保留在目录中", () => {
  const models = catalog("codearts/glm-5")
  assert.deepEqual(filterGatewayModels(models, new Map([["codearts", true]])), models)
})

test("没有任何可用渠道时隐藏聚合路由，有可用渠道时保留", () => {
  const models = catalog("aggregate/auto", "jet-hub-auto/default", "codearts/glm-5")
  assert.deepEqual(filterGatewayModels(models, new Map([["codearts", false]])), catalog())
  assert.deepEqual(filterGatewayModels(models, new Map([["codearts", true]])), models)
})

test("可见性不可用或渠道未知时保留原始目录，避免误删", () => {
  const models = catalog("codearts/glm-5", "future/model", "unprefixed")
  assert.equal(filterGatewayModels(models, null), models)
  assert.deepEqual(filterGatewayModels(models, new Map()), models)
  assert.deepEqual(filterGatewayModels(models, new Map([["codearts", false]])), catalog("future/model", "unprefixed"))
})
