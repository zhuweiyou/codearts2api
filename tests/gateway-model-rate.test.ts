import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { decorateGatewayModels, modelRateLabelOf, stripModelRate } from "../src/modules/gateway/model-rate.ts"

const { parseModelRoute } = await import("../node_modules/dsh-providers-hub/lib/openai-gateway/messages.js")

test("从模型展示名提取末尾费率，支持倍数、箭头促销与免费", () => {
  assert.equal(modelRateLabelOf("Qwen4-Max · x0.08"), "x0.08")
  assert.equal(modelRateLabelOf("Qwen4-Max · 需订阅 · x0.71"), "x0.71")
  assert.equal(modelRateLabelOf("DeepSeek-V4-Flash · x0.20→x0.10"), "x0.20→x0.10")
  assert.equal(modelRateLabelOf("GLM-5.3 · 免费"), "免费")
  assert.equal(modelRateLabelOf("Auto ×2"), "x2")
  assert.equal(modelRateLabelOf("Auto · 最低 x0.03"), "最低 x0.03")
  assert.equal(modelRateLabelOf("plain-model"), undefined)
  assert.equal(modelRateLabelOf("GPT-X5"), undefined)
  assert.equal(modelRateLabelOf("Qwen4-Max · 2"), undefined)
})

test("带费率的模型把费率追加到展示 id 与 name，并保留可调用 id", () => {
  const payload = decorateGatewayModels({
    object: "list",
    data: [{ id: "trae/qwen4-max", object: "model", name: "Qwen4-Max · x0.08" }],
  })
  assert.deepEqual(payload.data[0], {
    id: "trae/qwen4-max · x0.08",
    canonical_id: "trae/qwen4-max",
    object: "model",
    name: "Qwen4-Max · x0.08",
    rate: "x0.08",
  })
})

test("名称还没有费率时也不猜测，保持原样", () => {
  const model = { id: "trae/unknown", object: "model", name: "Unknown" }
  assert.deepEqual(decorateGatewayModels({ data: [model] }).data[0], model)
})

test("免费模型以「免费」后缀展示", () => {
  const payload = decorateGatewayModels({
    data: [{ id: "qodercn/qmodel", name: "Qwen3.8-Flash · 免费" }],
  })
  assert.equal(payload.data[0].id, "qodercn/qmodel · 免费")
  assert.equal(payload.data[0].canonical_id, "qodercn/qmodel")
  assert.equal(payload.data[0].rate, "免费")
})

test("重复装饰保持幂等，不会叠加费率", () => {
  const first = decorateGatewayModels({ data: [{ id: "trae/qwen4-max", name: "Qwen4-Max · x0.08" }] })
  const second = decorateGatewayModels(first)
  assert.equal(second.data[0].id, "trae/qwen4-max · x0.08")
  assert.equal(second.data[0].canonical_id, "trae/qwen4-max")
})

test("请求中的带费率 id 会还原成真实模型 id", () => {
  assert.equal(stripModelRate("trae/qwen4-max · x0.08"), "trae/qwen4-max")
  assert.equal(stripModelRate("qodercn/qmodel · 免费"), "qodercn/qmodel")
  assert.equal(stripModelRate("aggregate/auto · 最低 x0.03"), "aggregate/auto")
  assert.equal(stripModelRate("trae/qwen4-max"), "trae/qwen4-max")
})

test("上游路由解析会剥离展示用费率后缀", () => {
  assert.deepEqual(parseModelRoute("trae/qwen4-max · x0.08"), {
    provider: "trae",
    model: "qwen4-max",
  })
  assert.deepEqual(parseModelRoute("qodercn/qmodel · 免费"), {
    provider: "qodercn",
    model: "qmodel",
  })
  assert.deepEqual(parseModelRoute("trae/qwen4-max"), {
    provider: "trae",
    model: "qwen4-max",
  })
  // 模型名本身含 `·` 但不是费率时必须原样保留。
  assert.deepEqual(parseModelRoute("trae/model · preview"), {
    provider: "trae",
    model: "model · preview",
  })
})
