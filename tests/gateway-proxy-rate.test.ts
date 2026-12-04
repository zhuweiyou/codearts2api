import assert from "node:assert/strict"
import { PassThrough, Readable } from "node:stream"
import { test, vi } from "vite-plus/test"

import { createGatewayController } from "../src/modules/gateway/gateway.controller.ts"

function request(body: any) {
  const text = JSON.stringify(body)
  const stream: any = Readable.from([Buffer.from(text, "utf8")])
  stream.method = "POST"
  stream.headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(text)),
  }
  return stream
}

function response() {
  const stream: any = new PassThrough()
  stream.statusCode = 0
  stream.headers = {}
  stream.writeHead = (status: number, headers: any) => {
    stream.statusCode = status
    stream.headers = headers
  }
  return stream
}

test("反代不缓冲请求体，带费率的模型 ID 交由上游路由剥离", async () => {
  let seen: any
  vi.stubGlobal("fetch", async (_url: string, init: any) => {
    const chunks: Buffer[] = []
    for await (const chunk of init.body) chunks.push(Buffer.from(chunk))
    seen = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  })
  const controller = createGatewayController({
    host: {
      routes: new Map([
        [
          "/api/jet-hub",
          {
            fetch: async () =>
              Response.json({
                result: {
                  value: {
                    enabled: true,
                    running: true,
                    address: { host: "127.0.0.1", port: 8326 },
                  },
                },
              }),
          },
        ],
      ]),
    },
    logger: { warn() {}, info() {} },
  })
  const out = response()
  await controller.proxyToGateway(
    request({ model: "trae/qwen4-max · x0.08", messages: [] }),
    out,
    new URL("http://127.0.0.1/v1/chat/completions"),
  )
  assert.deepEqual(seen, { model: "trae/qwen4-max · x0.08", messages: [] })
  assert.equal(out.statusCode, 200)
})

test("callerGate 重写 body 后同步 content-length（防 UND_ERR_REQ_CONTENT_LENGTH_MISMATCH）", async () => {
  let seenHeaders: any
  let seenBodyText = ""
  vi.stubGlobal("fetch", async (_url: string, init: any) => {
    seenHeaders = init.headers
    const chunks: Buffer[] = []
    for await (const chunk of init.body) chunks.push(Buffer.from(chunk))
    seenBodyText = Buffer.concat(chunks).toString("utf8")
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  })
  const controller = createGatewayController({
    host: {
      routes: new Map([
        [
          "/api/jet-hub",
          {
            fetch: async () =>
              Response.json({
                result: {
                  value: { enabled: true, running: true, address: { host: "127.0.0.1", port: 8326 } },
                },
              }),
          },
        ],
      ]),
    },
    logger: { warn() {}, info() {} },
    callerGate: {
      inspect: async () => ({
        ok: true,
        entry: { id: "c1", name: "t", group: "g" },
        model: "trae/qwen4-max",
        body: JSON.stringify({ model: "trae/qwen4-max", messages: [] }),
      }),
      upstreamKey: async () => "sk-test",
      sendJson: () => {},
      filterModels: (x: any) => x,
      tapStream: (stream: any) => stream,
    } as any,
  })
  const out = response()
  await controller.proxyToGateway(
    request({ model: "trae/qwen4-max · x0.08", messages: [] }),
    out,
    new URL("http://127.0.0.1/v1/chat/completions"),
  )
  const headerLength = Number(
    typeof seenHeaders.get === "function" ? seenHeaders.get("content-length") : seenHeaders["content-length"],
  )
  assert.equal(headerLength, Buffer.byteLength(seenBodyText))
  assert.deepEqual(JSON.parse(seenBodyText), { model: "trae/qwen4-max", messages: [] })
  assert.equal(out.statusCode, 200)
})

test("model 非字符串（数字/缺失）不再 TypeError→500，而是 403/400 正常错误", async () => {
  const { _internal } = await import("../src/modules/caller-gate/caller-gate.service.ts")
  const match = _internal.compileGroup({ allow: ["*"] })
  // 非字符串 model（{} / null / 数字）必须安全落到 not-allowed 分支，不得抛错。
  const cases: unknown[] = [undefined, null, 123, {}]
  for (const model of cases) {
    const verdict = match(model as any)
    assert.equal(verdict.allowed, false)
    assert.ok(verdict.reason)
  }
})
