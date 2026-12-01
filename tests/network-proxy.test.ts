import { createServer, type Server } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { rpc, startTestApp } from "./helpers"

async function startProxyStub(): Promise<{ server: Server; url: string; connectTargets: string[] }> {
  const connectTargets: string[] = []
  const server = createServer((_req, res) => {
    res.writeHead(407, { "content-type": "text/plain" })
    res.end("proxy auth required")
  })
  server.on("connect", (req, socket) => {
    connectTargets.push(req.url ?? "")
    socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
    socket.destroy()
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const addr = server.address()
  if (typeof addr !== "object" || addr === null) throw new Error("server address unavailable")
  return { server, url: `http://127.0.0.1:${addr.port}`, connectTargets }
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

test("network.yaml 格式非法时启动 fail-fast 且报错自动掩码代理密码", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-net-bad-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  writeFileSync(
    join(home, "network.yaml"),
    `channels:
  gemini:
    proxy: ftp://user:MySecret999@127.0.0.1:21
`,
    "utf8",
  )

  let caught: unknown
  try {
    const app = await startTestApp({ home, gatewayEnabled: false })
    await app.close()
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof Error, "格式非法的 network.yaml 必须在启动阶段抛出错误")
  assert.match(caught.message, /代理地址无效/)
  assert.doesNotMatch(caught.message, /MySecret999/, "启动报错不得泄漏代理明文密码")
})

test("代理未监听仍可启动，且端到端 RPC 强制硬编码探测目标并让 gemini 命中渠道代理", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-net-ok-"))
  const prevProxy = process.env.HTTP_PROXY
  const prevHttpsProxy = process.env.HTTPS_PROXY

  const proxyStub = await startProxyStub()

  t.onTestFinished(async () => {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = prevProxy
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = prevHttpsProxy
    await closeServer(proxyStub.server)
    rmSync(home, { recursive: true, force: true })
  })

  // 验证全局 HTTP_PROXY 被完全忽略；qoder 指向未监听端口验证启动期不探测；codearts/qodercn 国内渠道配置代理会被告警忽略
  process.env.HTTP_PROXY = "http://127.0.0.1:45996"
  process.env.HTTPS_PROXY = "http://127.0.0.1:45996"

  writeFileSync(
    join(home, "network.yaml"),
    `channels:
  gemini:
    proxy: ${proxyStub.url}
  workbuddy:
    proxy: ${proxyStub.url}
  qoder:
    proxy: http://127.0.0.1:45997
  codearts:
    proxy: ${proxyStub.url}
  qodercn:
    proxy: ${proxyStub.url}
`,
    "utf8",
  )

  const app = await startTestApp({ home, gatewayEnabled: false })
  t.onTestFinished(() => app.close())

  // 1) 外部传入 probeUrl 必须被立即拒绝（探测目标已硬编码不可覆盖）
  const customBlocked = await rpc(app.origin, "network.probeExit", {
    channel: "gemini",
    probeUrl: "http://127.0.0.1:8080/healthz",
  })
  assert.equal(customBlocked.ok, false)
  assert.match(customBlocked.error.message, /probeUrl|硬编码/)
  assert.equal(proxyStub.connectTargets.length, 0)

  // 2) 不传 probeUrl 调用 gemini / workbuddy 探测：真实打向对应渠道代理并 CONNECT api.ipify.org:443
  const geminiProbe = await rpc(app.origin, "network.probeExit", {
    channel: "gemini",
  })
  assert.equal(geminiProbe.ok, false, "模拟代理返回 407 时应报出代理认证失败")
  assert.match(geminiProbe.error.message, /\[channel=gemini\].*407/)

  const workbuddyProbe = await rpc(app.origin, "network.probeExit", {
    channel: "workbuddy",
  })
  assert.equal(workbuddyProbe.ok, false, "模拟代理返回 407 时应报出代理认证失败")
  assert.match(workbuddyProbe.error.message, /\[channel=workbuddy\].*407/)
  assert.deepEqual(proxyStub.connectTargets, ["api.ipify.org:443", "api.ipify.org:443"])

  // 3) 未注册的未知渠道明确返回未知渠道错误
  const unknownProbe = await rpc(app.origin, "network.probeExit", {
    channel: "unknown-provider-xyz",
  })
  assert.equal(unknownProbe.ok, false)
  assert.match(unknownProbe.error.message, /未知渠道/)
})
