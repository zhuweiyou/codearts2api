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
