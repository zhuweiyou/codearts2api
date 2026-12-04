import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { fetchViaProxy, maskProxyUrl, parseProxyUrl } from "../src/modules/raccoon-proxy/proxy-transport.ts"
import { createRaccoonProxyPoolService, isRaccoonUrl } from "../src/modules/raccoon-proxy/raccoon-proxy.service.ts"

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

test("parseProxyUrl 与 maskProxyUrl 正确校验协议与掩码密码", () => {
  const parsed = parseProxyUrl("socks5h://alice:s3cr3t@127.0.0.1:1080")
  assert.equal(parsed.protocol, "socks5h")
  assert.equal(parsed.host, "127.0.0.1")
  assert.equal(parsed.port, 1080)
  assert.equal(parsed.username, "alice")
  assert.equal(parsed.password, "s3cr3t")

  const masked = maskProxyUrl("socks5h://alice:s3cr3t@127.0.0.1:1080")
  assert.doesNotMatch(masked, /s3cr3t/)
  assert.match(masked, /alice:\*\*\*@127\.0\.0\.1:1080/)

  assert.throws(() => parseProxyUrl("ftp://127.0.0.1:21"), /不支持的代理协议/)
  assert.throws(() => parseProxyUrl("not-a-url"), /格式无效/)
})

test("isRaccoonUrl 仅匹配 xiaohuanxiong.com 及其子域名", () => {
  assert.equal(isRaccoonUrl("https://xiaohuanxiong.com/api/web/points/v1/balance"), true)
  assert.equal(isRaccoonUrl("https://api.xiaohuanxiong.com/v2/chat"), true)
  assert.equal(isRaccoonUrl("https://www.googleapis.com/oauth2/v2/userinfo"), false)
  assert.equal(isRaccoonUrl("https://fakexiaohuanxiong.com/api"), false)
  assert.equal(isRaccoonUrl("http://127.0.0.1:8080/api/jet-hub"), false)
})

test("代理池支持持久化、轮询、失败冷却切换与回退直连", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-pool-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  let clock = 1_000_000
  const calls: string[] = []
  let failFirst = true

  const svc = createRaccoonProxyPoolService({
    home,
    now: () => clock,
    transport: async (_input, _init, proxy) => {
      calls.push(proxy.raw)
      if (proxy.raw === "http://127.0.0.1:7891" && failFirst) {
        throw new Error("ECONNREFUSED")
      }
      return new Response(JSON.stringify({ via: proxy.raw }), { status: 200 })
    },
  })
  await svc.load()

  const imported = await svc.importProxies(
    "# 注释行\nhttp://127.0.0.1:7891 # 节点1\nhttp://127.0.0.1:7892 节点2\nhttp://127.0.0.1:7891\n",
  )
  assert.equal(imported.added, 2)
  assert.equal(imported.skipped, 1)
  assert.equal(imported.errors.length, 0)

  await svc.updateSettings({ enabled: true, strategy: "round-robin", cooldownMs: 30_000, fallbackDirect: true })

  const directCalls: string[] = []
  const fakeBaseFetch = (async (input: RequestInfo | URL) => {
    directCalls.push(String(input))
    return new Response(JSON.stringify({ via: "direct" }), { status: 200 })
  }) as typeof fetch

  // 第 1 次请求：节点1失败并冷却，自动切换到节点2成功
  const res1 = await svc.fetchWithPool("https://xiaohuanxiong.com/api/test", undefined, fakeBaseFetch)
  assert.deepEqual(await res1.json(), { via: "http://127.0.0.1:7892" })
  assert.deepEqual(calls, ["http://127.0.0.1:7891", "http://127.0.0.1:7892"])
  assert.equal(directCalls.length, 0)

  const st1 = svc.getStatus()
  assert.equal(st1.summary.total, 2)
  assert.equal(st1.summary.healthy, 1)
  assert.equal(st1.proxies[0].healthy, false)
  assert.equal(st1.proxies[0].cooldownLeftMs, 30_000)

  // 第 2 次请求（冷却期内）：直接跳过节点1，走节点2
  calls.length = 0
  const res2 = await svc.fetchWithPool("https://xiaohuanxiong.com/api/test", undefined, fakeBaseFetch)
  assert.deepEqual(await res2.json(), { via: "http://127.0.0.1:7892" })
  assert.deepEqual(calls, ["http://127.0.0.1:7892"])

  // 冷却过期后，节点1恢复参与轮询
  clock += 31_000
  failFirst = false
  calls.length = 0
  const res3 = await svc.fetchWithPool("https://xiaohuanxiong.com/api/test", undefined, fakeBaseFetch)
  assert.equal(res3.status, 200)
  assert.equal(calls.length, 1)

  // 重新实例化后持久化配置应保留
  const reloaded = createRaccoonProxyPoolService({ home })
  await reloaded.load()
  const reloadedStatus = reloaded.getStatus()
  assert.equal(reloadedStatus.enabled, true)
  assert.equal(reloadedStatus.proxies.length, 2)
  assert.equal(reloadedStatus.proxies[0].name, "节点1")
  assert.equal(reloadedStatus.proxies[1].name, "节点2")
})

test("fetchViaProxy 真实通过 HTTP 正向代理转发请求并返回响应", async (t) => {
  const seen: string[] = []
  const proxyServer = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, proxied: true }))
  })
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()))
  t.onTestFinished(() => closeServer(proxyServer))
  const addr = proxyServer.address()
  assert.ok(addr && typeof addr === "object")

  const proxy = parseProxyUrl(`http://127.0.0.1:${addr.port}`)
  const response = await fetchViaProxy("http://xiaohuanxiong.com/api/web/points/v1/balance", { method: "GET" }, proxy)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, proxied: true })
  assert.deepEqual(seen, ["GET http://xiaohuanxiong.com/api/web/points/v1/balance"])
})
