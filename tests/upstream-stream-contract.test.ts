import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { test } from "vite-plus/test"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const require = createRequire(import.meta.url)
const entry = pathToFileURL(require.resolve("dsh-providers-hub"))
const { BuddyAdapter } = await import(new URL("buddy-adapter.js", entry).href)

async function consume(wire: string) {
  const adapter = new BuddyAdapter({
    credentialRef: "test",
    resolveCredential: async () => undefined,
    refresh: async () => {},
  })
  const chunks = []
  for await (const chunk of adapter.consumeSse(new Response(wire), { model: "deepseek-v4.1-flash" }, ""))
    chunks.push(chunk)
  return chunks
}

const text = 'data: {"choices":[{"index":0,"delta":{"content":"部分回答"},"finish_reason":null}]}\n\n'

test("buddy 正文后直接 EOF 不得伪造正常结束", async () => {
  await assert.rejects(
    () => consume(text),
    (error: any) => error.code === "TRANSPORT",
  )
})

test("buddy 收到明确 stop 后正常 EOF 仍能结束", async () => {
  const chunks = await consume(text + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
  assert.equal(chunks.at(-1)?.reason.kind, "stop")
})

test("buddy 只收到 DONE 的兼容结束标志仍正常结束", async () => {
  const chunks = await consume(text + "data: [DONE]\n\n")
  assert.equal(chunks.at(-1)?.reason.kind, "stop")
})

test("真实上游网关在模型首个 chunk 前发出 SSE 响应头", async () => {
  const { createOpenAiGateway } = await import(new URL("openai-gateway/server.js", entry).href)
  const reserve = createServer()
  reserve.listen(0, "127.0.0.1")
  await once(reserve, "listening")
  const port = (reserve.address() as any).port
  await new Promise<void>((resolve) => reserve.close(() => resolve()))
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  let generated = false
  const model = { id: "test", name: "test", contextWindow: 32000, maxOutputTokens: 4000 }
  const gateway = createOpenAiGateway({
    home: await mkdtemp(join(tmpdir(), "c2a-head-")),
    env: { DSH_OPENAI_GATEWAY_PORT: String(port), DSH_OPENAI_GATEWAY_API_KEY: "test-stream-key" },
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      listProviders: () => [{ id: "test" }],
      listModels: async () => [model],
      resolveModelInfo: async () => model,
      async *stream() {
        await ready
        generated = true
        yield { type: "text-delta", index: 0, text: "ok" }
        yield { type: "finish", reason: { kind: "stop" } }
      },
    },
  })
  const abort = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await gateway.start()
    const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      signal: abort.signal,
      headers: { "content-type": "application/json", authorization: "Bearer test-stream-key" },
      body: JSON.stringify({ model: "test/test", stream: true, messages: [{ role: "user", content: "test" }] }),
    })
    const response = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          release()
          reject(new Error("首 chunk 前未发响应头，外层保活无法启动"))
        }, 1000)
      }),
    ])
    assert.equal(response.status, 200)
    assert.equal(generated, false)
    release()
    assert.match(await response.text(), /\[DONE\]/)
  } finally {
    clearTimeout(timeout)
    release()
    abort.abort()
    await gateway.close()
  }
})
