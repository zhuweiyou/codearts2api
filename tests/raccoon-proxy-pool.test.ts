import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { createServer as createNetServer, type Server as NetServer } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  encodeIpv6Address,
  fetchViaProxy,
  maskProxyUrl,
  parseProxyUrl,
} from "../src/modules/raccoon-proxy/proxy-transport.ts"
import { createRaccoonProxyPoolService, isRaccoonUrl } from "../src/modules/raccoon-proxy/raccoon-proxy.service.ts"

async function closeHttpServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function closeNetServer(server: NetServer): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

test("parseProxyUrl 正确处理默认端口（SOCKS5=1080/HTTPS=443/HTTP=80）与密码掩码", () => {
  assert.equal(parseProxyUrl("socks5://127.0.0.1").port, 1080)
  assert.equal(parseProxyUrl("socks5h://proxy.example").port, 1080)
  assert.equal(parseProxyUrl("https://proxy.example").port, 443)
  assert.equal(parseProxyUrl("http://proxy.example").port, 80)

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

test("encodeIpv6Address 正确编码压缩 IPv6 与 IPv4 映射地址", () => {
  assert.equal(encodeIpv6Address("::1").toString("hex"), "00000000000000000000000000000001")
  assert.equal(encodeIpv6Address("2001:db8::1").toString("hex"), "20010db8000000000000000000000001")
  assert.equal(encodeIpv6Address("::ffff:127.0.0.1").toString("hex"), "00000000000000000000ffff7f000001")
})

test("isRaccoonUrl 仅匹配 xiaohuanxiong.com 及其子域名", () => {
  assert.equal(isRaccoonUrl("https://xiaohuanxiong.com/api/web/points/v1/balance"), true)
  assert.equal(isRaccoonUrl("https://api.xiaohuanxiong.com/v2/chat"), true)
  assert.equal(isRaccoonUrl("https://www.googleapis.com/oauth2/v2/userinfo"), false)
  assert.equal(isRaccoonUrl("https://fakexiaohuanxiong.com/api"), false)
  assert.equal(isRaccoonUrl("http://127.0.0.1:8080/api/jet-hub"), false)
})

test("代理池支持持久化、轮询、失败冷却切换、5xx 探测判定与多实例安全卸载", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-pool-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  let clock = 1_000_000
  const calls: string[] = []
  let failFirst = true
  let probeStatus = 200

  const svc = createRaccoonProxyPoolService({
    home,
    now: () => clock,
    transport: async (_input, init, proxy) => {
      if (init?.method === "HEAD") {
        return new Response(null, { status: probeStatus })
      }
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

  // 探测返回 502 时应判为不健康并带出状态码
  probeStatus = 502
  const probeBad = await svc.testProxy(svc.getStatus().proxies[1].id)
  assert.equal(probeBad.ok, false)
  assert.equal(probeBad.status, 502)
  assert.match(probeBad.error ?? "", /502/)

  // 恢复健康探测
  probeStatus = 200
  const probeOk = await svc.testProxy(svc.getStatus().proxies[1].id)
  assert.equal(probeOk.ok, true)
  assert.equal(probeOk.status, 200)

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

  // 多实例乱序卸载 fetch hook 后，应准确恢复原始 globalThis.fetch
  const beforeFetch = globalThis.fetch
  const r1 = svc.installGlobalFetchHook()
  const r2 = reloaded.installGlobalFetchHook()
  assert.notEqual(globalThis.fetch, beforeFetch)
  r1()
  assert.notEqual(globalThis.fetch, beforeFetch)
  r2()
  assert.equal(globalThis.fetch, beforeFetch)
})

test("fetchViaProxy：connectTimeoutMs 不切断 SSE 长连接，但会切断响应头超时与 AbortSignal", async (t) => {
  const proxyServer = createServer((req, res) => {
    if (req.url?.includes("/sse")) {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: frame-1\n\n")
      setTimeout(() => {
        res.write("data: frame-2\n\n")
        res.end()
      }, 350)
      return
    }
    if (req.url?.includes("/slow-header")) {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ slowHeaderOk: true }))
      }, 280)
      return
    }
    if (req.url?.includes("/hang")) {
      // 刻意不回响应头，测试显式 responseHeaderTimeoutMs 与 AbortSignal 生效
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()))
  t.onTestFinished(() => closeHttpServer(proxyServer))
  const addr = proxyServer.address()
  assert.ok(addr && typeof addr === "object")
  const proxy = parseProxyUrl(`http://127.0.0.1:${addr.port}`)

  // 1) SSE 长间隔（350ms）超过 connectTimeoutMs（120ms），不应被切断
  const sseRes = await fetchViaProxy("http://xiaohuanxiong.com/sse", { method: "GET" }, proxy, {
    connectTimeoutMs: 120,
  })
  assert.equal(sseRes.status, 200)
  const sseText = await sseRes.text()
  assert.match(sseText, /frame-1/)
  assert.match(sseText, /frame-2/)

  // 1.5) 慢响应头（TTFB 280ms 超过 connectTimeoutMs=120ms），隧道已建连，不应被 connectTimeoutMs 误杀
  const slowRes = await fetchViaProxy("http://xiaohuanxiong.com/slow-header", { method: "GET" }, proxy, {
    connectTimeoutMs: 120,
  })
  assert.equal(slowRes.status, 200)
  assert.deepEqual(await slowRes.json(), { slowHeaderOk: true })

  // 2) 显式指定 responseHeaderTimeoutMs 时，响应头挂起应及时中断报错
  await assert.rejects(
    () =>
      fetchViaProxy("http://xiaohuanxiong.com/hang", { method: "GET" }, proxy, {
        connectTimeoutMs: 100,
        responseHeaderTimeoutMs: 100,
      }),
    /超时/,
  )

  // 3) AbortSignal 主动取消应抛出 AbortError
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(
    () =>
      fetchViaProxy("http://xiaohuanxiong.com/hang", { method: "GET", signal: controller.signal }, proxy, {
        connectTimeoutMs: 5_000,
      }),
    (err: any) => err?.name === "AbortError",
  )
})

test("fetchViaProxy：HTTPS CONNECT 隧道正确发送权威目标与 Basic 代理认证头", async (t) => {
  const seenConnects: Array<{ url: string; auth: string | undefined }> = []
  const proxyServer = createServer((_req, res) => {
    res.writeHead(405)
    res.end()
  })
  proxyServer.on("connect", (req, socket) => {
    seenConnects.push({ url: req.url ?? "", auth: req.headers["proxy-authorization"] })
    socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
    socket.destroy()
  })
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()))
  t.onTestFinished(() => closeHttpServer(proxyServer))
  const addr = proxyServer.address()
  assert.ok(addr && typeof addr === "object")

  const proxy = parseProxyUrl(`http://alice:pass123@127.0.0.1:${addr.port}`)
  await assert.rejects(
    () => fetchViaProxy("https://xiaohuanxiong.com/api/web/points/v1/balance", { method: "GET" }, proxy),
    /CONNECT 失败.*407/,
  )
  assert.equal(seenConnects.length, 1)
  assert.equal(seenConnects[0].url, "xiaohuanxiong.com:443")
  assert.equal(seenConnects[0].auth, `Basic ${Buffer.from("alice:pass123").toString("base64")}`)
})

test("fetchViaProxy：SOCKS5 认证、socks5h 域名、socks5 本地解析与 IPv6 ATYP=0x04", async (t) => {
  const seen: Array<{ user: string; pass: string; atyp: number; addr: string; port: number }> = []

  const activeSockets = new Set<import("node:net").Socket>()
  // 启动一个最小真实 SOCKS5 服务端：校验 RFC 1929 认证，记录 ATYP/目标地址，并返回一条 HTTP 200 响应
  const socksServer = createNetServer((socket) => {
    activeSockets.add(socket)
    socket.once("close", () => activeSockets.delete(socket))
    let stage = 0
    let buf = Buffer.alloc(0)
    let authUser = ""
    let authPass = ""

    const process = () => {
      while (true) {
        if (stage === 0) {
          if (buf.length < 2) return
          const nMethods = buf[1]
          if (buf.length < 2 + nMethods) return
          const methods = buf.subarray(2, 2 + nMethods)
          buf = buf.subarray(2 + nMethods)
          assert.ok(methods.includes(0x02), "客户端必须宣告支持用户名/密码认证")
          socket.write(Buffer.from([0x05, 0x02]))
          stage = 1
        } else if (stage === 1) {
          if (buf.length < 2) return
          const uLen = buf[1]
          if (buf.length < 2 + uLen + 1) return
          const pLen = buf[2 + uLen]
          if (buf.length < 3 + uLen + pLen) return
          authUser = buf.subarray(2, 2 + uLen).toString("utf8")
          authPass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8")
          buf = buf.subarray(3 + uLen + pLen)
          const ok = authUser === "bob" && authPass === "pw"
          socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
          if (!ok) {
            socket.end()
            return
          }
          stage = 2
        } else if (stage === 2) {
          if (buf.length < 4) return
          const atyp = buf[3]
          let addrLen = 0
          let addrOffset = 4
          if (atyp === 0x01) addrLen = 4
          else if (atyp === 0x04) addrLen = 16
          else if (atyp === 0x03) {
            if (buf.length < 5) return
            addrLen = buf[4]
            addrOffset = 5
          }
          if (buf.length < addrOffset + addrLen + 2) return
          const rawAddr = buf.subarray(addrOffset, addrOffset + addrLen)
          const port = buf.readUInt16BE(addrOffset + addrLen)
          buf = buf.subarray(addrOffset + addrLen + 2)
          const addrStr =
            atyp === 0x01
              ? Array.from(rawAddr).join(".")
              : atyp === 0x04
                ? rawAddr.toString("hex")
                : rawAddr.toString("utf8")
          seen.push({ user: authUser, pass: authPass, atyp, addr: addrStr, port })
          // 回复成功（BND.ADDR = 0.0.0.0:0）
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          stage = 3
        } else if (stage === 3) {
          if (!buf.includes("\r\n\r\n")) return
          const body = JSON.stringify({ socksOk: true })
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          )
          return
        }
      }
    }

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk])
      process()
    })
  })
  await new Promise<void>((resolve) => socksServer.listen(0, "127.0.0.1", () => resolve()))
  t.onTestFinished(async () => {
    for (const sock of activeSockets) sock.destroy()
    await closeNetServer(socksServer)
  })
  const addr = socksServer.address()
  assert.ok(addr && typeof addr === "object")

  // 1) socks5h:// 远端域名解析（ATYP=0x03）
  const pSocks5h = parseProxyUrl(`socks5h://bob:pw@127.0.0.1:${addr.port}`)
  const res1 = await fetchViaProxy("http://xiaohuanxiong.com/v1/test", { method: "GET" }, pSocks5h)
  assert.equal(res1.status, 200)
  assert.deepEqual(await res1.json(), { socksOk: true })
  assert.equal(seen[0].atyp, 0x03)
  assert.equal(seen[0].addr, "xiaohuanxiong.com")
  assert.equal(seen[0].port, 80)

  // 2) socks5:// 本地 DNS 解析 localhost → IPv4 (0x01) 或 IPv6 (0x04)，不再发 0x03
  const pSocks5 = parseProxyUrl(`socks5://bob:pw@127.0.0.1:${addr.port}`)
  const res2 = await fetchViaProxy("http://localhost:8080/ping", { method: "GET" }, pSocks5)
  assert.equal(res2.status, 200)
  assert.ok(seen[1].atyp === 0x01 || seen[1].atyp === 0x04)
  assert.equal(seen[1].port, 8080)

  // 3) IPv6 目标字面量 [::1] → ATYP=0x04 且 16 字节编码正确
  const res3 = await fetchViaProxy("http://[::1]:9090/v6", { method: "GET" }, pSocks5h)
  assert.equal(res3.status, 200)
  assert.equal(seen[2].atyp, 0x04)
  assert.equal(seen[2].addr, "00000000000000000000000000000001")
  assert.equal(seen[2].port, 9090)

  // 4) 认证错误应明确报 SOCKS5 代理认证失败
  const pBadAuth = parseProxyUrl(`socks5h://bob:wrong@127.0.0.1:${addr.port}`)
  await assert.rejects(() => fetchViaProxy("http://xiaohuanxiong.com/v1/test", { method: "GET" }, pBadAuth), /认证失败/)
})

test("按账号均衡分配、账号单独绑定 IP 与 IP 不可用重均衡开关", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-balance-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-1", provider: "raccoon", nickname: "商汤1号", enabled: true, credentialRef: "R1" },
        { id: "acc-2", provider: "raccoon", nickname: "商汤2号", enabled: true, credentialRef: "R2" },
        { id: "acc-3", provider: "raccoon", nickname: "商汤3号", enabled: true, credentialRef: "R3" },
        { id: "acc-4", provider: "raccoon", nickname: "商汤4号", enabled: true, credentialRef: "R4" },
      ],
    }),
    "utf8",
  )

  const usedByAccount: Record<string, string[]> = {}
  let brokenProxyUrl = ""

  const svc = createRaccoonProxyPoolService({
    home,
    resolveCredential: async (ref) => JSON.stringify({ access_token: `tok-${ref}` }),
    transport: async (_input, init, proxy) => {
      const auth = new Headers(init?.headers).get("authorization") ?? ""
      if (proxy.raw === brokenProxyUrl) {
        throw new Error("ECONNREFUSED")
      }
      usedByAccount[auth] = usedByAccount[auth] ?? []
      usedByAccount[auth].push(proxy.raw)
      return new Response(JSON.stringify({ via: proxy.raw }), { status: 200 })
    },
  })
  await svc.load()

  const p1 = (await svc.addProxy({ url: "http://127.0.0.1:8001", name: "IP-A" })).entry
  const p2 = (await svc.addProxy({ url: "http://127.0.0.1:8002", name: "IP-B" })).entry
  await svc.updateSettings({
    enabled: true,
    strategy: "account-balanced",
    rebalanceOnFailure: true,
    fallbackDirect: false,
  })

  // 1) 4 个账号在 2 个 IP 上自动均衡：每个 IP 恰好分配 2 个账号
  const stBalanced = await svc.getStatusAsync()
  assert.equal(stBalanced.proxies[0].assignedAccounts.length, 2)
  assert.equal(stBalanced.proxies[1].assignedAccounts.length, 2)

  // 2) 将 acc-1 单独绑定到 IP-B（p2），且剩余账号自动均衡（IP-A 2个，IP-B 2个）
  const stBound = await svc.setAccountBinding("acc-1", [p2.id])
  const acc1View = stBound.accounts.find((a) => a.accountId === "acc-1")!
  assert.equal(acc1View.mode, "bound")
  assert.equal(acc1View.effectiveProxyId, p2.id)
  assert.equal(stBound.proxies[0].assignedAccounts.length, 2)
  assert.equal(stBound.proxies[1].assignedAccounts.length, 2)

  const directFetch = (async () => new Response("direct", { status: 200 })) as typeof fetch

  // 3) acc-1 发起请求时走它单独绑定的 IP-B
  const rBound = await svc.fetchWithPool(
    "https://xiaohuanxiong.com/api/test",
    { headers: { Authorization: "Bearer tok-R1" } },
    directFetch,
  )
  assert.deepEqual(await rBound.json(), { via: "http://127.0.0.1:8002" })

  // 4) 当 IP-B 不可用且 rebalanceOnFailure=true 时，acc-1 自动均衡到健康的 IP-A
  brokenProxyUrl = "http://127.0.0.1:8002"
  const rRebalanced = await svc.fetchWithPool(
    "https://xiaohuanxiong.com/api/test",
    { headers: { Authorization: "Bearer tok-R1" } },
    directFetch,
  )
  assert.deepEqual(await rRebalanced.json(), { via: "http://127.0.0.1:8001" })
  const stAfterFail = await svc.getStatusAsync()
  assert.equal(stAfterFail.accounts.find((a) => a.accountId === "acc-1")?.mode, "rebalanced")
  assert.equal(stAfterFail.accounts.find((a) => a.accountId === "acc-1")?.effectiveProxyId, p1.id)

  // 5) 关闭 rebalanceOnFailure=false（且 fallbackDirect=false）后，IP-B 不可用时 acc-1 不漂移到 IP-A，明确报错
  await svc.updateSettings({ rebalanceOnFailure: false, fallbackDirect: false })
  const stStrict = await svc.getStatusAsync()
  assert.equal(stStrict.accounts.find((a) => a.accountId === "acc-1")?.mode, "unavailable")
  await assert.rejects(
    () =>
      svc.fetchWithPool(
        "https://xiaohuanxiong.com/api/test",
        { headers: { Authorization: "Bearer tok-R1" } },
        directFetch,
      ),
    /绑定的代理 IP 当前均不可用/,
  )

  // 6) 持久化重新加载后绑定与 rebalanceOnFailure 均保留
  const reloaded = createRaccoonProxyPoolService({ home })
  await reloaded.load()
  const reloadedSt = await reloaded.getStatusAsync()
  assert.equal(reloadedSt.rebalanceOnFailure, false)
  assert.deepEqual(reloadedSt.accounts.find((a) => a.accountId === "acc-1")?.boundProxyIds, [p2.id])
})

test("同一 IP 下只要有一个账号正常，其他账号报 429/502 或偶发异常时不将该 IP 判为冷却", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-ip-health-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-ok", provider: "raccoon", nickname: "正常号", enabled: true, credentialRef: "OK" },
        { id: "acc-bad", provider: "raccoon", nickname: "异常号", enabled: true, credentialRef: "BAD" },
      ],
    }),
    "utf8",
  )

  let badMode: "429" | "502" | "neterr" = "429"
  const svc = createRaccoonProxyPoolService({
    home,
    resolveCredential: async (ref) => JSON.stringify({ access_token: `tok-${ref}` }),
    transport: async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization")
      if (auth === "Bearer tok-OK") return new Response("{}", { status: 200 })
      if (badMode === "429") return new Response("rate limited", { status: 429 })
      if (badMode === "502") return new Response("bad gateway", { status: 502 })
      throw new Error("socket hang up")
    },
  })
  await svc.load()
  const p1 = (await svc.addProxy({ url: "http://127.0.0.1:9001", name: "共享IP" })).entry
  await svc.updateSettings({ enabled: true, strategy: "account-balanced", fallbackDirect: false })

  const directFetch = (async () => new Response("direct", { status: 200 })) as typeof fetch

  // 1) 正常号先通过该 IP 成功一次
  const okRes = await svc.fetchWithPool(
    "https://xiaohuanxiong.com/api/test",
    { headers: { Authorization: "Bearer tok-OK" } },
    directFetch,
  )
  assert.equal(okRes.status, 200)

  // 2) 异常号在该 IP 上遇到 429 限流、502 失效、以及**偶发**网络异常（未达连续 3 次阈值）时，
  //    因为同 IP 下还有近期正常号，IP 必须保持健康不冷却
  badMode = "429"
  assert.equal(
    (
      await svc.fetchWithPool(
        "https://xiaohuanxiong.com/api/test",
        { headers: { Authorization: "Bearer tok-BAD" } },
        directFetch,
      )
    ).status,
    429,
  )
  assert.equal(svc.getStatus().proxies.find((p) => p.id === p1.id)?.healthy, true)

  badMode = "502"
  assert.equal(
    (
      await svc.fetchWithPool(
        "https://xiaohuanxiong.com/api/test",
        { headers: { Authorization: "Bearer tok-BAD" } },
        directFetch,
      )
    ).status,
    502,
  )
  assert.equal(svc.getStatus().proxies.find((p) => p.id === p1.id)?.healthy, true)

  badMode = "neterr"
  await assert.rejects(() =>
    svc.fetchWithPool(
      "https://xiaohuanxiong.com/api/test",
      { headers: { Authorization: "Bearer tok-BAD" } },
      directFetch,
    ),
  )
  const st = svc.getStatus().proxies.find((p) => p.id === p1.id)!
  assert.equal(st.healthy, true, "同 IP 下存在近期正常账号时，不应因单账号偶发异常进入冷却")
  assert.equal(st.cooldownLeftMs, 0)
})

test("无法归因到账号的通用代理失败仍会冷却 IP", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-generic-health-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [{ id: "acc-ok", provider: "raccoon", nickname: "正常号", enabled: true, credentialRef: "OK" }],
    }),
    "utf8",
  )

  const svc = createRaccoonProxyPoolService({
    home,
    resolveCredential: async (ref) => JSON.stringify({ access_token: `tok-${ref}` }),
    transport: async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization")
      if (auth === "Bearer tok-OK") return new Response("{}", { status: 200 })
      throw new Error("socket hang up")
    },
  })
  await svc.load()
  const p1 = (await svc.addProxy({ url: "http://127.0.0.1:9002", name: "共享IP" })).entry
  await svc.updateSettings({ enabled: true, strategy: "account-balanced", fallbackDirect: false })

  const directFetch = (async () => new Response("direct", { status: 200 })) as typeof fetch

  // 先让该 IP 上存在一个正常账号
  const ok = await svc.fetchWithPool(
    "https://xiaohuanxiong.com/api/test",
    { headers: { Authorization: "Bearer tok-OK" } },
    directFetch,
  )
  assert.equal(ok.status, 200)

  // 无 Authorization 的请求无法归因到具体账号；它失败时不能被其他正常账号兜底为“IP 健康”
  await assert.rejects(() => svc.fetchWithPool("https://xiaohuanxiong.com/api/test", undefined, directFetch))
  const st = svc.getStatus().proxies.find((p) => p.id === p1.id)!
  assert.equal(st.healthy, false, "通用代理失败没有 accountId，不能因为该 IP 有正常账号就跳过冷却")
  assert.ok(st.cooldownLeftMs > 0)
})

test("代理/链路级错误（ECONNREFUSED）即使同 IP 有其他正常账号也冷却 IP", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-proxy-level-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-ok", provider: "raccoon", nickname: "正常号", enabled: true, credentialRef: "OK" },
        { id: "acc-bad", provider: "raccoon", nickname: "异常号", enabled: true, credentialRef: "BAD" },
      ],
    }),
    "utf8",
  )

  const svc = createRaccoonProxyPoolService({
    home,
    resolveCredential: async (ref) => JSON.stringify({ access_token: `tok-${ref}` }),
    transport: async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization")
      if (auth === "Bearer tok-OK") return new Response("{}", { status: 200 })
      // 明确是链路级错误：不允许被同 IP 其他正常账号豁免
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9003"), { code: "ECONNREFUSED" })
    },
  })
  await svc.load()
  const p1 = (await svc.addProxy({ url: "http://127.0.0.1:9003", name: "共享IP" })).entry
  await svc.updateSettings({ enabled: true, strategy: "account-balanced", fallbackDirect: false })
  const directFetch = (async () => new Response("direct", { status: 200 })) as typeof fetch

  const ok = await svc.fetchWithPool(
    "https://xiaohuanxiong.com/api/test",
    { headers: { Authorization: "Bearer tok-OK" } },
    directFetch,
  )
  assert.equal(ok.status, 200)

  await assert.rejects(() =>
    svc.fetchWithPool(
      "https://xiaohuanxiong.com/api/test",
      { headers: { Authorization: "Bearer tok-BAD" } },
      directFetch,
    ),
  )
  const st = svc.getStatus().proxies.find((p) => p.id === p1.id)!
  assert.equal(st.healthy, false, "代理链路级错误必须冷却 IP，不能被其他账号的成功掩盖")
  assert.ok(st.cooldownLeftMs > 0)
})

test("单账号偶发异常前两次豁免，连续第 3 次即冷却 IP", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-transient-limit-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-ok", provider: "raccoon", nickname: "正常号", enabled: true, credentialRef: "OK" },
        { id: "acc-bad", provider: "raccoon", nickname: "异常号", enabled: true, credentialRef: "BAD" },
      ],
    }),
    "utf8",
  )

  const svc = createRaccoonProxyPoolService({
    home,
    resolveCredential: async (ref) => JSON.stringify({ access_token: `tok-${ref}` }),
    transport: async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization")
      if (auth === "Bearer tok-OK") return new Response("{}", { status: 200 })
      throw new Error("socket hang up")
    },
  })
  await svc.load()
  const p1 = (await svc.addProxy({ url: "http://127.0.0.1:9004", name: "共享IP" })).entry
  await svc.updateSettings({ enabled: true, strategy: "account-balanced", fallbackDirect: false })
  const directFetch = (async () => new Response("direct", { status: 200 })) as typeof fetch

  const ok = await svc.fetchWithPool(
    "https://xiaohuanxiong.com/api/test",
    { headers: { Authorization: "Bearer tok-OK" } },
    directFetch,
  )
  assert.equal(ok.status, 200)

  const badCall = () =>
    svc.fetchWithPool(
      "https://xiaohuanxiong.com/api/test",
      { headers: { Authorization: "Bearer tok-BAD" } },
      directFetch,
    )

  // 前两次属于「单账号偶发异常」，同 IP 有近期成功账号，暂时不冷却
  await assert.rejects(badCall)
  assert.equal(svc.getStatus().proxies.find((p) => p.id === p1.id)?.healthy, true)
  await assert.rejects(badCall)
  assert.equal(svc.getStatus().proxies.find((p) => p.id === p1.id)?.healthy, true)

  // 第三次达到阈值：不再豁免，必须冷却，避免坏 IP 被另一个健康账号无限期掩盖
  await assert.rejects(badCall)
  const st = svc.getStatus().proxies.find((p) => p.id === p1.id)!
  assert.equal(st.healthy, false, "同一账号连续异常达到阈值后应冷却 IP")
  assert.ok(st.cooldownLeftMs > 0)
})

test("停用账号不占用代理负载名额，但仍出现在账号视图里", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-raccoon-disabled-load-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "jet-hub"), { recursive: true })
  writeFileSync(
    join(home, "jet-hub", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-on", provider: "raccoon", nickname: "启用号", enabled: true, credentialRef: "ON" },
        { id: "acc-off", provider: "raccoon", nickname: "停用号", enabled: false, credentialRef: "OFF" },
      ],
    }),
    "utf8",
  )

  const svc = createRaccoonProxyPoolService({ home, resolveCredential: async () => JSON.stringify({}) })
  await svc.load()
  await svc.addProxy({ url: "http://127.0.0.1:9005", name: "共享IP" })
  await svc.updateSettings({ enabled: true, strategy: "account-balanced" })
  const status = await svc.getStatusAsync()
  const proxy = status.proxies[0]
  assert.equal(
    proxy.assignedAccounts.some((a) => a.accountId === "acc-off"),
    false,
    "停用账号不应占用代理负载名额",
  )
  assert.equal(
    proxy.assignedAccounts.some((a) => a.accountId === "acc-on"),
    true,
    "启用账号仍应出现在负载分配里",
  )
  assert.equal(
    status.accounts.some((a) => a.accountId === "acc-off"),
    true,
    "停用账号仍应出现在账号视图里（便于界面展示）",
  )
})
