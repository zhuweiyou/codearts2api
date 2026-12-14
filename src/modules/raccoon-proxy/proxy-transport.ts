/**
 * 轻量级 HTTP / HTTPS / SOCKS5 / SOCKS5H 代理传输层（纯 Node 标准库）。
 *
 * 设计目标：
 * - 零外部依赖（不引入额外 undici，避免跨实例 Dispatcher 契约冲突）；
 * - 完整支持 HTTP/HTTPS CONNECT 隧道与 SOCKS5/SOCKS5H（含用户名/密码认证、本地/远端 DNS、IPv6 ATYP=0x04）；
 * - 拆分连接/响应头超时（connectTimeoutMs）与读空闲超时（readIdleTimeoutMs），避免误断 SSE 长连接；
 * - 保留流式响应背压（res.pause/resume）与 AbortSignal 取消语义。
 */

import { lookup as dnsLookup } from "node:dns/promises"
import * as http from "node:http"
import * as https from "node:https"
import * as net from "node:net"
import * as tls from "node:tls"

export type ProxyProtocol = "http" | "https" | "socks5" | "socks5h"
export type FetchInput = Parameters<typeof fetch>[0]

export interface ParsedProxyUrl {
  raw: string
  protocol: ProxyProtocol
  host: string
  port: number
  username?: string
  password?: string
}

export interface ProxyTransportOptions {
  /** 仅用于建立代理 TCP 连接、SOCKS5/CONNECT 握手与 TLS 握手的超时（毫秒），默认 15s。 */
  connectTimeoutMs?: number
  /** 等待上游 HTTP 响应头（TTFB）的超时（毫秒）；未设置默认 300s，显式传 0 表示不限制。 */
  responseHeaderTimeoutMs?: number
  /** 收到响应头后的读空闲超时（毫秒）；未设置则不限制，由调用方 AbortSignal 控制，避免切断 SSE 长连接。 */
  readIdleTimeoutMs?: number
}

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"])
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
/** 默认等待响应头的上限：足够覆盖模型长思考，又不至于让挂死的代理无限占住请求。 */
const DEFAULT_RESPONSE_HEADER_TIMEOUT_MS = 300_000
const STATUS_WITHOUT_BODY = new Set([101, 204, 205, 304])

function defaultPortForProtocol(protocol: string): number {
  if (protocol === "https:") return 443
  if (protocol === "socks5:" || protocol === "socks5h:") return 1080
  return 80
}

/** 解析并校验代理地址。非法时抛出可读错误（不含明文密码）。 */
export function parseProxyUrl(raw: string): ParsedProxyUrl {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("代理地址不能为空")
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error("代理地址格式无效，请使用 http://、https://、socks5:// 或 socks5h:// 协议")
  }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`不支持的代理协议 ${parsed.protocol}，仅支持 http / https / socks5 / socks5h`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  if (!host) throw new Error("代理地址缺少主机名")
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPortForProtocol(parsed.protocol)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("代理端口无效，需为 1–65535 之间的整数")
  }
  const protocol = parsed.protocol.slice(0, -1) as ProxyProtocol
  return {
    raw: trimmed,
    protocol,
    host,
    port,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
  }
}

/** 掩码代理地址中的密码，用于展示与日志。 */
export function maskProxyUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.password) {
      parsed.password = "***"
    }
    return parsed.toString().replace(/\/$/, "")
  } catch {
    return raw.replace(/:([^:@/]+)@/, ":***@")
  }
}

/** 将 IPv6 地址（含 :: 压缩与 IPv4 映射形态）编码为 16 字节大端 Buffer。 */
export function encodeIpv6Address(rawIp: string): Buffer {
  const clean = rawIp.replace(/^\[|\]$/g, "").split("%")[0]
  let normalized = clean
  const lastColon = normalized.lastIndexOf(":")
  if (lastColon !== -1 && normalized.includes(".")) {
    const ipv4Part = normalized.slice(lastColon + 1)
    const octets = ipv4Part.split(".").map((part) => Number.parseInt(part, 10))
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error(`无效的 IPv6 地址：${rawIp}`)
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = normalized.split("::")
  if (halves.length > 2) throw new Error(`无效的 IPv6 地址：${rawIp}`)
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : []
  const missing = 8 - left.length - right.length
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) {
    throw new Error(`无效的 IPv6 地址：${rawIp}`)
  }
  const groups = halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left
  if (groups.length !== 8) throw new Error(`无效的 IPv6 地址：${rawIp}`)

  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i], 16)
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
      throw new Error(`无效的 IPv6 地址：${rawIp}`)
    }
    buf.writeUInt16BE(val, i * 2)
  }
  return buf
}

function makeAbortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error("The operation was aborted.")
  err.name = "AbortError"
  return err
}

function connectSocket(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal))
      return
    }
    const socket = net.connect({ host, port })
    let settled = false
    const cleanup = () => {
      socket.setTimeout(0)
      socket.removeListener("connect", onConnect)
      socket.removeListener("error", onError)
      socket.removeListener("timeout", onTimeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }
    const onConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    const onError = (err: Error) => fail(err)
    const onTimeout = () => fail(new Error(`代理连接超时（${timeoutMs}ms）`))
    const onAbort = () => fail(makeAbortError(signal))

    socket.setTimeout(timeoutMs)
    socket.once("connect", onConnect)
    socket.once("error", onError)
    socket.once("timeout", onTimeout)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function upgradeToTls(
  socket: net.Socket,
  servername: string,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy()
      reject(makeAbortError(signal))
      return
    }
    const cleanServername = servername.replace(/^\[|\]$/g, "")
    const tlsSocket = tls.connect({
      socket,
      servername: net.isIP(cleanServername) ? undefined : cleanServername,
    })
    let settled = false
    const cleanup = () => {
      tlsSocket.setTimeout(0)
      tlsSocket.removeListener("secureConnect", onConnect)
      tlsSocket.removeListener("error", onError)
      tlsSocket.removeListener("timeout", onTimeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      tlsSocket.destroy()
      reject(err)
    }
    const onConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(tlsSocket)
    }
    const onError = (err: Error) => fail(err)
    const onTimeout = () => fail(new Error(`TLS 握手超时（${timeoutMs}ms）`))
    const onAbort = () => fail(makeAbortError(signal))

    tlsSocket.setTimeout(timeoutMs)
    tlsSocket.once("secureConnect", onConnect)
    tlsSocket.once("error", onError)
    tlsSocket.once("timeout", onTimeout)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function readExactBytes(
  socket: net.Socket,
  count: number,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal))
      return
    }
    const chunks: Buffer[] = []
    let remaining = count
    let settled = false
    const cleanup = () => {
      socket.setTimeout(0)
      socket.removeListener("readable", onReadable)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
      socket.removeListener("end", onClose)
      socket.removeListener("timeout", onTimeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onReadable = () => {
      while (remaining > 0) {
        const exact = socket.read(remaining) as Buffer | null
        if (exact !== null) {
          chunks.push(exact)
          remaining -= exact.length
          continue
        }
        const avail = socket.read() as Buffer | null
        if (avail === null) break
        if (avail.length <= remaining) {
          chunks.push(avail)
          remaining -= avail.length
        } else {
          chunks.push(avail.subarray(0, remaining))
          socket.unshift(avail.subarray(remaining))
          remaining = 0
        }
      }
      if (remaining === 0 && !settled) {
        settled = true
        cleanup()
        resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, count))
      }
    }
    const onError = (err: Error) => fail(err)
    const onClose = () => fail(new Error("SOCKS5 代理提前关闭连接"))
    const onTimeout = () => fail(new Error(`SOCKS5 握手超时（${timeoutMs}ms）`))
    const onAbort = () => fail(makeAbortError(signal))

    socket.setTimeout(timeoutMs)
    socket.on("readable", onReadable)
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.once("end", onClose)
    socket.once("timeout", onTimeout)
    signal?.addEventListener("abort", onAbort, { once: true })
    onReadable()
  })
}

async function openHttpConnectTunnel(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<net.Socket> {
  const rawSocket = await connectSocket(proxy.host, proxy.port, timeoutMs, signal)
  const tunnelSocket: net.Socket =
    proxy.protocol === "https" ? await upgradeToTls(rawSocket, proxy.host, timeoutMs, signal) : rawSocket

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      tunnelSocket.destroy()
      reject(makeAbortError(signal))
      return
    }
    const cleanHost = targetHost.replace(/^\[|\]$/g, "")
    const authority = `${cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost}:${targetPort}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, "Proxy-Connection: Keep-Alive"]
    if (proxy.username !== undefined || proxy.password !== undefined) {
      const token = Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")
      lines.push(`Proxy-Authorization: Basic ${token}`)
    }
    lines.push("", "")

    let buf = Buffer.alloc(0)
    let settled = false
    const cleanup = () => {
      tunnelSocket.setTimeout(0)
      tunnelSocket.removeListener("data", onData)
      tunnelSocket.removeListener("error", onError)
      tunnelSocket.removeListener("close", onClose)
      tunnelSocket.removeListener("timeout", onTimeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      tunnelSocket.destroy()
      reject(err)
    }
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const sep = buf.indexOf("\r\n\r\n")
      if (sep === -1) {
        if (buf.length > 16_384) fail(new Error("HTTP 代理响应头过大"))
        return
      }
      const headText = buf.subarray(0, sep).toString("latin1")
      const statusLine = headText.split("\r\n")[0] ?? ""
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine)
      const statusCode = match ? Number.parseInt(match[1], 10) : 0
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`HTTP 代理 CONNECT 失败：${statusLine || "未知状态"}`))
        return
      }
      settled = true
      cleanup()
      const rest = buf.subarray(sep + 4)
      if (rest.length > 0) tunnelSocket.unshift(rest)
      resolve(tunnelSocket)
    }
    const onError = (err: Error) => fail(err)
    const onClose = () => fail(new Error("HTTP 代理在 CONNECT 完成前关闭连接"))
    const onTimeout = () => fail(new Error(`HTTP 代理 CONNECT 超时（${timeoutMs}ms）`))
    const onAbort = () => fail(makeAbortError(signal))

    tunnelSocket.setTimeout(timeoutMs)
    tunnelSocket.on("data", onData)
    tunnelSocket.once("error", onError)
    tunnelSocket.once("close", onClose)
    tunnelSocket.once("timeout", onTimeout)
    signal?.addEventListener("abort", onAbort, { once: true })
    tunnelSocket.write(lines.join("\r\n"))
  })
}

async function buildSocks5AddressPayload(proxy: ParsedProxyUrl, rawTargetHost: string): Promise<Buffer> {
  const cleanHost = rawTargetHost.replace(/^\[|\]$/g, "")
  let resolvedHost = cleanHost
  let ipKind = net.isIP(resolvedHost)

  // socks5:// 按本地 DNS 解析语义先查 IP；socks5h:// 将域名原样交给代理端解析
  if (ipKind === 0 && proxy.protocol === "socks5") {
    const resolved = await dnsLookup(cleanHost)
    resolvedHost = resolved.address
    ipKind = net.isIP(resolvedHost)
  }

  if (ipKind === 4) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(resolvedHost.split(".").map(Number))])
  }
  if (ipKind === 6) {
    return Buffer.concat([Buffer.from([0x04]), encodeIpv6Address(resolvedHost)])
  }
  const hostBuf = Buffer.from(cleanHost, "utf8")
  if (hostBuf.length > 255) throw new Error("目标主机名超过 SOCKS5 域名长度上限")
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
}

async function openSocks5Tunnel(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<net.Socket> {
  const addrPayload = await buildSocks5AddressPayload(proxy, targetHost)
  const socket = await connectSocket(proxy.host, proxy.port, timeoutMs, signal)
  try {
    const hasAuth = proxy.username !== undefined || proxy.password !== undefined
    const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])
    socket.write(methods)

    const greeting = await readExactBytes(socket, 2, timeoutMs, signal)
    if (greeting[0] !== 0x05) throw new Error(`SOCKS5 协议版本异常：${greeting[0]}`)
    const method = greeting[1]
    if (method === 0xff) throw new Error("SOCKS5 代理拒绝了所有认证方式")

    if (method === 0x02) {
      const userBuf = Buffer.from(proxy.username ?? "", "utf8")
      const passBuf = Buffer.from(proxy.password ?? "", "utf8")
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("SOCKS5 用户名或密码超过 255 字节上限")
      }
      socket.write(
        Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]),
      )
      const authReply = await readExactBytes(socket, 2, timeoutMs, signal)
      if (authReply[1] !== 0x00) throw new Error("SOCKS5 代理认证失败")
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 代理返回了不支持的认证方式：${method}`)
    }

    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPayload, portBuf]))

    const replyHead = await readExactBytes(socket, 4, timeoutMs, signal)
    if (replyHead[0] !== 0x05) throw new Error(`SOCKS5 响应版本异常：${replyHead[0]}`)
    if (replyHead[1] !== 0x00) throw new Error(`SOCKS5 代理连接目标失败（状态码 0x${replyHead[1].toString(16)}）`)

    const atyp = replyHead[3]
    if (atyp === 0x01) {
      await readExactBytes(socket, 6, timeoutMs, signal)
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1, timeoutMs, signal)
      await readExactBytes(socket, lenBuf[0] + 2, timeoutMs, signal)
    } else if (atyp === 0x04) {
      await readExactBytes(socket, 18, timeoutMs, signal)
    } else {
      throw new Error(`SOCKS5 响应地址类型异常：${atyp}`)
    }
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function normalizeBody(body: RequestInit["body"] | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === "string") return Buffer.from(body, "utf8")
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8")
  if (typeof (body as Blob).arrayBuffer === "function") {
    return Buffer.from(await (body as Blob).arrayBuffer())
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    const chunks: Buffer[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
  return Buffer.from(String(body), "utf8")
}

function collectHeaders(input: FetchInput, init?: RequestInit): Record<string, string> {
  const merged = new Headers(input instanceof Request ? input.headers : undefined)
  if (init?.headers) {
    const overrides = new Headers(init.headers)
    overrides.forEach((value, key) => merged.set(key, value))
  }
  const out: Record<string, string> = {}
  merged.forEach((value, key) => {
    out[key] = value
  })
  return out
}

function toResponseHeaders(rawHeaders: string[]): Headers {
  const headers = new Headers()
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i], rawHeaders[i + 1])
  }
  return headers
}

/**
 * 复用已建立好的代理隧道 Socket 的一次性 Agent。
 * 注意：不能传 `agent: false` + `createConnection`，Node 的默认 Agent 会忽略它并重新直连目标主机。
 */
class PreconnectedSocketAgent extends http.Agent {
  private readonly socket: net.Socket
  constructor(socket: net.Socket) {
    super({ keepAlive: false })
    this.socket = socket
  }
  override createConnection(): net.Socket {
    return this.socket
  }
}

/** 通过指定代理发送单次 WHATWG fetch 请求（支持流式 SSE、背压与 AbortSignal）。 */
export async function fetchViaProxy(
  input: FetchInput,
  init: RequestInit | undefined,
  proxy: ParsedProxyUrl,
  options: ProxyTransportOptions = {},
): Promise<Response> {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const responseHeaderTimeoutMs = options.responseHeaderTimeoutMs ?? DEFAULT_RESPONSE_HEADER_TIMEOUT_MS
  const readIdleTimeoutMs = options.readIdleTimeoutMs
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  if (signal?.aborted) throw makeAbortError(signal)

  const targetUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const targetHostname = targetUrl.hostname.replace(/^\[|\]$/g, "")
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
  const headers = collectHeaders(input, init)
  const rawBody = init?.body !== undefined ? init.body : input instanceof Request ? input.body : undefined
  const bodyBuf = method === "GET" || method === "HEAD" ? undefined : await normalizeBody(rawBody)

  if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["content-length"] = String(bodyBuf.length)
  }

  const isTargetHttps = targetUrl.protocol === "https:"
  const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : isTargetHttps ? 443 : 80

  let preconnectedSocket: net.Socket | undefined
  let useHttpForwardProxy = false

  if (proxy.protocol === "socks5" || proxy.protocol === "socks5h") {
    const tunnel = await openSocks5Tunnel(proxy, targetHostname, targetPort, connectTimeoutMs, signal)
    preconnectedSocket = isTargetHttps ? await upgradeToTls(tunnel, targetHostname, connectTimeoutMs, signal) : tunnel
  } else if (isTargetHttps) {
    const tunnel = await openHttpConnectTunnel(proxy, targetHostname, targetPort, connectTimeoutMs, signal)
    preconnectedSocket = await upgradeToTls(tunnel, targetHostname, connectTimeoutMs, signal)
  } else {
    useHttpForwardProxy = true
  }

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      preconnectedSocket?.destroy()
      reject(makeAbortError(signal))
      return
    }

    let req: http.ClientRequest
    let responseReceived = false
    const onAbort = () => {
      const err = makeAbortError(signal)
      req.destroy(err)
      if (!responseReceived) reject(err)
    }

    const requestCallback = (res: http.IncomingMessage) => {
      responseReceived = true
      // 收到响应头后立即关闭连接/响应头阶段超时，避免切断 SSE 长思考或长间隔流式响应
      req.setTimeout(0)
      if (readIdleTimeoutMs !== undefined && readIdleTimeoutMs > 0) {
        res.setTimeout(readIdleTimeoutMs, () => {
          res.destroy(new Error(`代理读取响应超时（${readIdleTimeoutMs}ms）`))
        })
      }

      const status = res.statusCode ?? 502
      const responseHeaders = toResponseHeaders(res.rawHeaders)
      if (method === "HEAD" || STATUS_WITHOUT_BODY.has(status)) {
        res.resume()
        signal?.removeEventListener("abort", onAbort)
        resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }))
        return
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const onResAbort = () => {
            res.destroy()
            controller.error(makeAbortError(signal))
          }
          signal?.addEventListener("abort", onResAbort, { once: true })
          res.on("data", (chunk: Buffer) => {
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              res.pause()
            }
          })
          res.once("end", () => {
            signal?.removeEventListener("abort", onResAbort)
            signal?.removeEventListener("abort", onAbort)
            controller.close()
          })
          res.once("error", (err) => {
            signal?.removeEventListener("abort", onResAbort)
            signal?.removeEventListener("abort", onAbort)
            controller.error(err)
          })
        },
        pull() {
          res.resume()
        },
        cancel() {
          signal?.removeEventListener("abort", onAbort)
          res.destroy()
          req.destroy()
        },
      })

      resolve(new Response(stream, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }))
    }

    if (useHttpForwardProxy) {
      const proxyHeaders: Record<string, string> = {
        host: targetUrl.host,
        ...headers,
      }
      if (proxy.username !== undefined || proxy.password !== undefined) {
        const token = Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")
        proxyHeaders["proxy-authorization"] = `Basic ${token}`
      }
      const mod = proxy.protocol === "https" ? https : http
      req = mod.request(
        {
          host: proxy.host,
          port: proxy.port,
          method,
          path: targetUrl.href,
          headers: proxyHeaders,
        },
        requestCallback,
      )
    } else {
      const sock = preconnectedSocket!
      req = http.request(
        {
          hostname: targetHostname,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: {
            host: targetUrl.host,
            ...headers,
          },
          agent: new PreconnectedSocketAgent(sock),
        },
        requestCallback,
      )
    }

    // 正向 HTTP 代理在 socket 尚未建连时也受 connectTimeoutMs 保护，建连后立刻解除
    if (useHttpForwardProxy) {
      req.once("socket", (socket) => {
        if (!socket.connecting) return
        const onConnectTimeout = () => {
          const err = new Error(`代理连接超时（${connectTimeoutMs}ms）`)
          req.destroy(err)
        }
        const onConnected = () => {
          socket.removeListener("timeout", onConnectTimeout)
          socket.setTimeout(0)
        }
        socket.setTimeout(connectTimeoutMs, onConnectTimeout)
        // HTTPS 代理是 TLSSocket：等 secureConnect 才代表 TLS 握手完成；
        // 只等 "connect" 会在明文 TCP 连上后提前清掉超时，TLS 握手就失去保护。
        socket.once((socket as { encrypted?: boolean }).encrypted === true ? "secureConnect" : "connect", onConnected)
      })
    }

    // 仅当调用方显式指定 responseHeaderTimeoutMs 时才在等待响应头阶段启用超时，
    // 避免模型长思考 / 慢首字（TTFB > 15s）被代理层误断。
    if (responseHeaderTimeoutMs !== undefined && responseHeaderTimeoutMs > 0) {
      req.setTimeout(responseHeaderTimeoutMs, () => {
        if (responseReceived) return
        const err = new Error(`等待代理响应头超时（${responseHeaderTimeoutMs}ms）`)
        req.destroy(err)
      })
    }
    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort)
      if (!responseReceived) reject(err)
    })
    signal?.addEventListener("abort", onAbort, { once: true })

    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}
