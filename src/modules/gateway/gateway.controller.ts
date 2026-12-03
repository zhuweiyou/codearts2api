/** `/v1/*` HTTP boundary: preserve streaming semantics and caller authentication. */
import { once } from "node:events"
import { PassThrough, Readable } from "node:stream"

import { READONLY_V1_PATHS } from "../../core/upstream.ts"
import { readBody } from "../../http/body.ts"
import { sendAdminJson } from "../../http/security.ts"
import { GatewayStream, retryableStreamError } from "./gateway-stream.ts"
import { createGatewayTargetResolver } from "./gateway.service.ts"

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])
const STREAM_PATHS = new Set(["/v1/chat/completions", "/v1/completions", "/v1/responses"])

export function createGatewayController({ host, callerGate, logger, upstreamTimeoutMs }: any) {
  const resolveGatewayTarget = createGatewayTargetResolver({ host })

  async function proxyToGateway(request: any, response: any, url: any) {
    const startedAt = Date.now()
    const target = await resolveGatewayTarget()
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue
      if (Array.isArray(value)) for (const item of value) headers.append(key, item)
      else headers.set(key, value as string)
    }
    const method = request.method ?? "GET"
    const hasBody = method !== "GET" && method !== "HEAD"
    const streamPath = STREAM_PATHS.has(url.pathname)
    let gateEntry: any = null
    let gateModel
    let gateBody
    if (callerGate) {
      const verdict = await callerGate.inspect(request, url, method)
      if (!verdict.ok) {
        callerGate.sendJson(response, verdict.status ?? 403, { error: verdict.error })
        return
      }
      if (!verdict.disabled) {
        gateEntry = verdict.entry ?? null
        gateModel = verdict.model
        gateBody = verdict.body
        const upstreamKey = await callerGate.upstreamKey()
        if (upstreamKey) headers.set("authorization", `Bearer ${upstreamKey}`)
        if (gateEntry?.id) headers.set("x-caller-id", String(gateEntry.id))
      }
    }
    // Only replay a bounded, identical request, never an already-consumed IncomingMessage.
    if (streamPath && hasBody && gateBody === undefined) gateBody = await readBody(request, 300 * 1024 * 1024)
    if (gateBody !== undefined) headers.delete("content-length")
    const maxAttempts = streamPath && gateBody !== undefined ? 3 : 1
    let active: AbortController | undefined
    let output: PassThrough | undefined
    let tapped: Readable | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const onClose = () => {
      clearInterval(heartbeat)
      if (!response.writableFinished) {
        active?.abort()
        output?.destroy()
        tapped?.destroy()
      }
    }
    response.once("close", onClose)
    const write = async (wire: string) => {
      if (response.destroyed || !output || output.destroyed) throw new Error("client disconnected")
      if (!output.write(wire)) await once(output, "drain", { signal: active!.signal })
    }
    const openOutput = (upstream: any, isStream: boolean) => {
      const outHeaders: any = {}
      upstream.headers.forEach((value: string, key: string) => {
        if (HOP_BY_HOP.has(key.toLowerCase())) return
        // fetch decompresses the body, so encoded lengths/encoding no longer describe our bytes.
        if (key === "content-encoding" || key === "content-length") return
        outHeaders[key] = value
      })
      if (isStream) {
        outHeaders["cache-control"] = "no-cache, no-transform"
        outHeaders["x-accel-buffering"] = "no"
      }
      response.writeHead(upstream.status, outHeaders)
      response.flushHeaders()
      output = new PassThrough()
      tapped =
        callerGate && !READONLY_V1_PATHS.has(url.pathname)
          ? callerGate.tapStream(output, {
              status: upstream.status,
              callerId: gateEntry?.id,
              callerName: gateEntry?.name,
              callerGroup: gateEntry?.group,
              model: gateModel,
              path: url.pathname,
              startedAt,
              stream: isStream,
            })
          : output
      tapped.on("error", () => response.destroy())
      tapped.pipe(response)
      if (isStream) {
        heartbeat = setInterval(() => {
          if (output && !output.destroyed && !output.writableNeedDrain) output.write(": keepalive\n\n")
        }, 2000)
        heartbeat.unref()
      }
    }
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        active = new AbortController()
        const controller = active
        let idle: ReturnType<typeof setTimeout>
        const resetIdle = () => {
          clearTimeout(idle)
          idle = setTimeout(() => controller.abort(new Error("upstream idle timeout")), upstreamTimeoutMs ?? 600_000)
          idle.unref()
        }
        resetIdle()
        const parser = new GatewayStream(url.pathname === "/v1/responses")
        let sentPayload = false
        let source: Readable | undefined
        let sseAttempt = false
        const forward = async (frames: string[]) => {
          // Retry only before *any* model content/control item has been forwarded.
          if (
            !sentPayload &&
            !parser.hasPayload &&
            parser.error &&
            retryableStreamError(parser.error) &&
            attempt + 1 < maxAttempts
          )
            return false
          if (!parser.hasPayload && parser.terminal && !parser.error && attempt + 1 < maxAttempts) return false
          for (const wire of frames) await write(wire)
          sentPayload ||= parser.hasPayload
          return true
        }
        try {
          let upstream: any
          try {
            upstream = await fetch(
              `http://${target.host === "0.0.0.0" ? "127.0.0.1" : target.host}:${target.port}${url.pathname}${url.search}`,
              {
                method,
                headers,
                body: gateBody ?? (hasBody ? request : undefined),
                ...(hasBody ? { duplex: "half" } : {}),
                signal: controller.signal,
              } as any,
            )
          } catch (error) {
            if (response.destroyed) return
            if (attempt + 1 < maxAttempts) continue
            if (output) {
              await write(parser.failure("gateway_unreachable", "本机网关连接失败"))
              output.end()
            } else
              sendAdminJson(response, 502, {
                error: {
                  message: `本机网关不可达（${target.host}:${target.port}）。请在 /admin 里确认网关已开启。`,
                  type: "server_error",
                  code: "gateway_unreachable",
                },
              })
            logger?.warn?.(`[proxy] 网关不可达：${String((error as any)?.cause ?? error)}`)
            return
          }
          resetIdle()
          const isStream =
            upstream.ok && streamPath && String(upstream.headers.get("content-type") ?? "").includes("event-stream")
          if (callerGate && gateEntry && url.pathname === "/v1/models" && upstream.ok) {
            const payload = await upstream.json()
            callerGate.sendJson(response, 200, callerGate.filterModels(payload, gateEntry))
            return
          }
          if (!isStream) {
            if (streamPath && [408, 429, 500, 502, 503, 504].includes(upstream.status) && attempt + 1 < maxAttempts) {
              await upstream.body?.cancel()
              continue
            }
            if (output) {
              const error = { status: upstream.status, message: (await upstream.text()).slice(0, 1000) }
              await write(parser.failure("upstream_error", error.message))
              output.end()
              return
            }
            openOutput(upstream, false)
            if (upstream.body) {
              source = Readable.fromWeb(upstream.body)
              for await (const chunk of source) {
                resetIdle()
                if (!output!.write(chunk)) await once(output!, "drain", { signal: controller.signal })
              }
            }
            output!.end()
            return
          }
          if (!output) openOutput(upstream, true)
          sseAttempt = true
          source = Readable.fromWeb(upstream.body)
          let retry = false
          for await (const chunk of source) {
            resetIdle()
            if (!(await forward(parser.push(Buffer.from(chunk))))) {
              retry = true
              break
            }
            if (parser.done || parser.error || (url.pathname === "/v1/responses" && parser.terminal)) break
          }
          if (retry) continue
          if (!(await forward(parser.end()))) continue
          if (!parser.hasPayload && retryableStreamError(parser.error) && attempt + 1 < maxAttempts) continue
          if (!parser.terminal)
            await write(parser.failure("upstream_stream_truncated", "上游流在结束标记前中断，请重试当前请求"))
          else if (!parser.hasPayload && !parser.error)
            await write(parser.failure("upstream_empty_completion", "上游未返回正文或工具调用"))
          else if (url.pathname !== "/v1/responses" && !parser.done) await write("data: [DONE]\n\n")
          output!.end()
          return
        } catch (error) {
          if (response.destroyed) return
          if (sseAttempt && !sentPayload && !parser.hasPayload && attempt + 1 < maxAttempts) continue
          logger?.warn?.(`[proxy] 上游流中断：${String(error)}`)
          if (output && !sseAttempt) {
            response.destroy()
          } else if (output) {
            await write(parser.failure("upstream_stream_truncated", "上游连接中断，当前响应未完成"))
            output.end()
          } else
            sendAdminJson(response, 502, {
              error: { code: "gateway_unreachable", message: "本机网关连接失败", type: "server_error" },
            })
          return
        } finally {
          clearTimeout(idle!)
          source?.destroy()
          controller.abort()
        }
      }
    } finally {
      clearInterval(heartbeat)
      // Keep cancellation wired until the response actually finishes draining.
      if (response.destroyed) onClose()
    }
  }
  return { proxyToGateway }
}
