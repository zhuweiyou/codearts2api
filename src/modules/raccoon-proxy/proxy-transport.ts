/**
 * 轻量级 HTTP / HTTPS / SOCKS5 / SOCKS5H 代理传输层（纯 Node 标准库）。
 *
 * 设计目标：
 * - 零外部依赖（不引入额外 undici，避免跨实例 Dispatcher 契约冲突）；
 * - 完整支持 HTTP/HTTPS CONNECT 隧道与 SOCKS5/SOCKS5H（含用户名/密码认证）；
 * - 保留流式响应（SSE 逐块透传，不缓冲）与 AbortSignal 取消语义。
 */

import * as http from "node:http"
import * as https from "node:https"
import * as net from "node:net"
import * as tls from "node:tls"

export type ProxyProtocol = "http" | "https" | "socks5" | "socks5h"

export interface ParsedProxyUrl {
  raw: string
  protocol: ProxyProtocol
  host: string
  port: number
  username?: string
  password?: string
}

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"])
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const STATUS_WITHOUT_BODY = new Set([101, 204, 205, 304])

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
  const host = parsed.hostname
  if (!host) throw new Error("代理地址缺少主机名")
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80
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
    const tlsSocket = tls.connect({
      socket,
      servername: net.isIP(servername) ? undefined : servername,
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
    let total = 0
    let settled = false
    const cleanup = () => {
      socket.setTimeout(0)
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
      socket.removeListener("timeout", onTimeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      total += chunk.length
      if (total >= count) {
        settled = true
        cleanup()
        const combined = Buffer.concat(chunks, total)
        if (total > count) {
          socket.unshift(combined.subarray(count))
        }
        resolve(combined.subarray(0, count))
      }
    }
    const onError = (err: Error) => fail(err)
    const onClose = () => fail(new Error("SOCKS5 代理提前关闭连接"))
    const onTimeout = () => fail(new Error(`SOCKS5 握手超时（${timeoutMs}ms）`))
    const onAbort = () => fail(makeAbortError(signal))

    socket.setTimeout(timeoutMs)
    socket.on("data", onData)
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.once("timeout", onTimeout)
    signal?.addEventListener("abort", onAbort, { once: true })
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
    const authority = `${targetHost.includes(":") ? `[${targetHost}]` : targetHost}:${targetPort}`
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

async function openSocks5Tunnel(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<net.Socket> {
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

    const ipKind = net.isIP(targetHost)
    let addrPayload: Buffer
    if (ipKind === 4) {
      addrPayload = Buffer.concat([Buffer.from([0x01]), Buffer.from(targetHost.split(".").map(Number))])
    } else {
      const hostBuf = Buffer.from(targetHost, "utf8")
      if (hostBuf.length > 255) throw new Error("目标主机名超过 SOCKS5 域名长度上限")
      addrPayload = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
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

export type FetchInput = Parameters<typeof fetch>[0]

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

/** 通过指定代理发送单次 WHATWG fetch 请求（支持流式 SSE 与 AbortSignal）。 */
export async function fetchViaProxy(
  input: FetchInput,
  init: RequestInit | undefined,
  proxy: ParsedProxyUrl,
  options: { connectTimeoutMs?: number } = {},
): Promise<Response> {
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  if (signal?.aborted) throw makeAbortError(signal)

  const targetUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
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
    const tunnel = await openSocks5Tunnel(proxy, targetUrl.hostname, targetPort, timeoutMs, signal)
    preconnectedSocket = isTargetHttps ? await upgradeToTls(tunnel, targetUrl.hostname, timeoutMs, signal) : tunnel
  } else if (isTargetHttps) {
    const tunnel = await openHttpConnectTunnel(proxy, targetUrl.hostname, targetPort, timeoutMs, signal)
    preconnectedSocket = await upgradeToTls(tunnel, targetUrl.hostname, timeoutMs, signal)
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
    const onAbort = () => {
      const err = makeAbortError(signal)
      req.destroy(err)
      reject(err)
    }

    const requestCallback = (res: http.IncomingMessage) => {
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
          timeout: timeoutMs,
        },
        requestCallback,
      )
    } else {
      const sock = preconnectedSocket!
      req = http.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: {
            host: targetUrl.host,
            ...headers,
          },
          agent: false,
          createConnection: () => sock,
        },
        requestCallback,
      )
    }

    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort)
      reject(err)
    })
    req.once("timeout", () => {
      const err = new Error(`代理请求超时（${timeoutMs}ms）`)
      req.destroy(err)
      reject(err)
    })
    signal?.addEventListener("abort", onAbort, { once: true })

    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}
