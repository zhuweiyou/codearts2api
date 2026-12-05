import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createUsageRecorder } from "../src/modules/caller-gate/usage-recorder.service.ts"
import { utc8Day } from "../src/core/day.ts"
import { GatewayStream } from "../src/modules/gateway/gateway-stream.ts"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "vite-plus/test"

import { createGatewayController } from "../src/modules/gateway/gateway.controller.ts"

const frame = (delta: any = {}, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

async function serve(t: any, handler: any) {
  const server = createServer(handler)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return `http://127.0.0.1:${(server.address() as any).port}`
}

async function proxy(t: any, handler: any, options: any = {}) {
  const origin = await serve(t, handler)
  const port = Number(new URL(origin).port)
  const host = {
    routes: new Map([
      [
        "/api/jet-hub",
        { fetch: async () => Response.json({ result: { value: { address: { host: "127.0.0.1", port } } } }) },
      ],
    ]),
  }
  const controller = createGatewayController({ host, ...options })
  return serve(t, (req: any, res: any) => {
    controller
      .proxyToGateway(req, res, new URL(req.url, "http://localhost"))
      .catch((error: Error) => res.destroy(error))
  })
}

function events(wire: string) {
  return wire.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n")
    return !data || data === "[DONE]" ? [] : [JSON.parse(data)]
  })
}

const chat = (origin: string) =>
  fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "codearts/test", stream: true, messages: [{ role: "user", content: "test" }] }),
  })

test("重复工具名和 id 在客户端只拼接一次，参数分片保持不变", async (t) => {
  const origin = await proxy(t, (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const argumentsDelta of ['{"text":', '"你好"', "}"]) {
      res.write(
        frame({
          tool_calls: [
            { index: 0, id: "call_1", type: "function", function: { name: "Write", arguments: argumentsDelta } },
          ],
        }),
      )
    }
    res.end(frame({}, "tool_calls") + "data: [DONE]\n\n")
  })
  const response = await chat(origin)
  const calls = events(await response.text()).flatMap((event) => event.choices?.[0]?.delta?.tool_calls ?? [])
  assert.equal(calls.map((call) => call.function?.name ?? "").join(""), "Write")
  assert.equal(calls.map((call) => call.id ?? "").join(""), "call_1")
  assert.equal(calls.map((call) => call.function?.arguments ?? "").join(""), '{"text":"你好"}')
})

test("持续有流量的响应超过超时总时长仍能完整结束", async (t) => {
  const origin = await proxy(
    t,
    async (_req: any, res: any) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (let i = 0; i < 8; i++) {
        res.write(frame({ content: "x" }))
        await delay(45)
      }
      res.end(frame({}, "stop") + "data: [DONE]\n\n")
    },
    { upstreamTimeoutMs: 180 },
  )
  const wire = await (await chat(origin)).text()
  assert.equal(
    events(wire)
      .map((event) => event.choices?.[0]?.delta?.content ?? "")
      .join(""),
    "xxxxxxxx",
  )
  assert.match(wire, /\[DONE\]/)
})

test("没有结束标志的 EOF 明确报错，不能静默当作成功", async (t) => {
  const origin = await proxy(t, (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(frame({ content: "半截回答" }))
  })
  const wire = await (await chat(origin)).text()
  assert.ok(events(wire).some((event) => event.error?.code === "upstream_stream_truncated"))
  assert.ok(!events(wire).some((event) => event.choices?.[0]?.finish_reason === "stop"))
})

test("首帧瞬态错误只在零输出时重试同一上游", async (t) => {
  let attempts = 0
  const origin = await proxy(t, (_req: any, res: any) => {
    attempts++
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (attempts === 1)
      res.end(
        'data: {"error":{"code":"upstream_error","status":503,"message":"temporarily unavailable"}}\n\ndata: [DONE]\n\n',
      )
    else res.end(frame({ content: "恢复后的回答" }) + frame({}, "stop") + "data: [DONE]\n\n")
  })
  const wire = await (await chat(origin)).text()
  assert.equal(
    events(wire)
      .map((event) => event.choices?.[0]?.delta?.content ?? "")
      .join(""),
    "恢复后的回答",
  )
  assert.equal(attempts, 2)
  assert.equal(
    events(wire).some((event) => event.error),
    false,
  )
})

test("已输出内容后发生错误不重放请求，保留原始错误", async (t) => {
  let attempts = 0
  const origin = await proxy(t, (_req: any, res: any) => {
    attempts++
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(
      frame({ content: "已输出" }) +
        'data: {"error":{"status":503,"code":"busy","message":"overloaded"}}\n\ndata: [DONE]\n\n',
    )
  })
  const wire = await (await chat(origin)).text()
  assert.equal(attempts, 1)
  assert.ok(events(wire).some((event) => event.error?.code === "busy"))
})

test("上游静默时在首个 token 前发送保活，且不污染 SSE 帧", async (t) => {
  const origin = await proxy(t, async (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.flushHeaders()
    await delay(2300)
    res.end(frame({ content: "完成" }) + frame({}, "stop") + "data: [DONE]\n\n")
  })
  const response = await chat(origin)
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /^:/)
  let wire = new TextDecoder().decode(first.value)
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    wire += new TextDecoder().decode(chunk.value)
  }
  assert.equal(
    events(wire)
      .map((event) => event.choices?.[0]?.delta?.content ?? "")
      .join(""),
    "完成",
  )
})

test("客户端在首个 token 前取消时，上游连接立即释放", async (t) => {
  let upstreamClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    upstreamClosed = resolve
  })
  const origin = await proxy(t, (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.flushHeaders()
    res.on("close", upstreamClosed)
  })
  const abort = new AbortController()
  const response = await fetch(`${origin}/v1/chat/completions`, { method: "POST", body: "{}", signal: abort.signal })
  abort.abort()
  await Promise.race([
    closed,
    delay(1000).then(() => {
      throw new Error("上游连接未取消")
    }),
  ])
  await response.body?.cancel().catch(() => {})
})

test("非流式 JSON 响应原样透传", async (t) => {
  const json = JSON.stringify({ choices: [{ message: { content: "普通 JSON" }, finish_reason: "stop" }] })
  const origin = await proxy(t, (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(json) })
    res.end(json)
  })
  assert.equal(await (await chat(origin)).text(), json)
})

test("UTF-8 和 CRLF 按字节拆分仍保留完整正文与末帧", () => {
  const parser = new GatewayStream(false)
  const input = Buffer.from((frame({ content: "你好🙂" }) + frame({}, "stop")).replaceAll("\n", "\r\n").trimEnd())
  const output = []
  for (const byte of input) output.push(...parser.push(Buffer.from([byte])))
  output.push(...parser.end())
  assert.equal(
    events(output.join(""))
      .map((event) => event.choices?.[0]?.delta?.content ?? "")
      .join(""),
    "你好🙂",
  )
  assert.equal(parser.terminal, true)
})

test("多个工具和真正的名称增量分别保留", () => {
  const parser = new GatewayStream(false)
  const input =
    frame({
      tool_calls: [
        { index: 0, id: "a", function: { name: "Wr", arguments: "{" } },
        { index: 1, id: "b", function: { name: "Read", arguments: "{}" } },
      ],
    }) +
    frame({
      tool_calls: [
        { index: 0, function: { name: "ite", arguments: "}" } },
        { index: 1, id: "b", function: { name: "Read", arguments: "" } },
      ],
    })
  const calls = events(parser.push(Buffer.from(input)).join("")).flatMap((event) => event.choices[0].delta.tool_calls)
  assert.equal(
    calls
      .filter((call) => call.index === 0)
      .map((call) => call.function.name ?? "")
      .join(""),
    "Write",
  )
  assert.equal(
    calls
      .filter((call) => call.index === 1)
      .map((call) => call.function.name ?? "")
      .join(""),
    "Read",
  )
})

test("认证错误不重试且补齐 Chat 结束标记", async (t) => {
  let attempts = 0
  const origin = await proxy(t, (_req: any, res: any) => {
    attempts++
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end('data: {"error":{"status":401,"code":"AUTH","message":"expired"}}\n\n')
  })
  const wire = await (await chat(origin)).text()
  assert.equal(attempts, 1)
  assert.equal(events(wire)[0].error.code, "AUTH")
  assert.match(wire, /data: \[DONE\]\n\n$/)
})

test("重试耗尽时错误必须出现在 DONE 前", async (t) => {
  let attempts = 0
  const bodies: string[] = []
  const origin = await proxy(t, async (req: any, res: any) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    bodies.push(Buffer.concat(body).toString())
    attempts++
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end("data: [DONE]\n\n")
  })
  const wire = await (await chat(origin)).text()
  assert.equal(attempts, 3)
  assert.equal(new Set(bodies).size, 1)
  assert.ok(wire.indexOf("upstream_empty_completion") >= 0)
  assert.ok(wire.indexOf("upstream_empty_completion") < wire.indexOf("[DONE]"))
  assert.equal(wire.match(/\[DONE\]/g)?.length, 1)
})

test("Responses 在 completed 中携带最终输出不被判为空响应", async (t) => {
  const final = {
    type: "response.completed",
    response: {
      id: "resp_test",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "最终输出" }] }],
    },
  }
  const origin = await proxy(t, (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(`event: response.completed\ndata: ${JSON.stringify(final)}\n\n`)
  })
  const wire = await (await fetch(`${origin}/v1/responses`, { method: "POST", body: "{}" })).text()
  assert.deepEqual(events(wire), [final])
})

test("旧版 completions 的 text 与 Chat refusal 保留为有效输出", async (t) => {
  let attempts = 0
  const origin = await proxy(t, (req: any, res: any) => {
    attempts++
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(
      (req.url === "/v1/completions"
        ? 'data: {"choices":[{"index":0,"text":"text"}]}\n\n'
        : frame({ refusal: "refused" })) + frame({}, "stop"),
    )
  })
  for (const path of ["/v1/completions", "/v1/chat/completions"]) {
    const wire = await (await fetch(origin + path, { method: "POST", body: "{}" })).text()
    assert.equal(
      events(wire).some((event) => event.error),
      false,
    )
    assert.match(wire, /\[DONE\]/)
  }
  assert.equal(attempts, 2)
})

test("客户端取消时关闭记账旁路，避免残留 Transform", async (t) => {
  let tap!: PassThrough
  const callerGate = {
    inspect: async () => ({ ok: true, disabled: true }),
    tapStream: (source: any) => {
      tap = new PassThrough()
      source.pipe(tap)
      return tap
    },
  }
  const origin = await proxy(
    t,
    (_req: any, res: any) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.flushHeaders()
    },
    { callerGate },
  )
  const abort = new AbortController()
  await fetch(`${origin}/v1/chat/completions`, { method: "POST", body: "{}", signal: abort.signal })
  abort.abort()
  await Promise.race([
    once(tap, "close"),
    delay(1000).then(() => {
      throw new Error("记账 Transform 未释放")
    }),
  ])
})

test("非流式正文中途断开不能重放或混入 SSE 错误", async (t) => {
  let attempts = 0
  const origin = await proxy(t, async (_req: any, res: any) => {
    attempts++
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"choices":[')
    await delay(50)
    res.destroy()
  })
  const response = await chat(origin)
  await assert.rejects(() => response.text())
  assert.equal(attempts, 1)
})

test("Responses 断流按失败记录用量状态", async (t) => {
  const logDir = await mkdtemp(join(tmpdir(), "c2a-stream-usage-"))
  const recorder = createUsageRecorder({ logDir })
  const callerGate = { inspect: async () => ({ ok: true, disabled: true }), ...recorder }
  const origin = await proxy(
    t,
    (_req: any, res: any) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"half"}\n\n')
    },
    { callerGate },
  )
  const wire = await (await fetch(`${origin}/v1/responses`, { method: "POST", body: "{}" })).text()
  assert.ok(events(wire).some((event) => event.type === "response.failed"))
  await recorder.log({ sync: true })
  const entries = (await readFile(join(logDir, `${utc8Day()}.jsonl`), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(entries[0].status, 502)
  assert.equal(entries[0].error_code, "upstream_stream_truncated")
})

test("上游空闲超时向已输出客户端报告失败而非正常 stop", async (t) => {
  let attempts = 0
  const origin = await proxy(
    t,
    (_req: any, res: any) => {
      attempts++
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(frame({ content: "half" }))
    },
    { upstreamTimeoutMs: 80 },
  )
  const wire = await (await chat(origin)).text()
  assert.equal(attempts, 1)
  assert.ok(events(wire).some((event) => event.error?.code === "upstream_stream_truncated"))
})

test("大于高水位的下游背压仍收到完整输出", async (t) => {
  const content = "x".repeat(256 * 1024)
  const origin = await proxy(t, (_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(frame({ content }) + frame({}, "stop") + "data: [DONE]\n\n")
  })
  const wire = await (await chat(origin)).text()
  assert.equal(events(wire)[0].choices[0].delta.content, content)
  assert.equal(
    events(wire).some((event) => event.error),
    false,
  )
})
