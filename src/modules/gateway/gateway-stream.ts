/** SSE framing and protocol checks at the public gateway boundary. */
import { StringDecoder } from "node:string_decoder"

export class GatewayStream {
  private decoder = new StringDecoder("utf8")
  private buffer = ""
  private held: string[] = []
  private heldBytes = 0
  private tools = new Map<string, { name: string; id: string }>()
  hasPayload = false
  terminal = false
  done = false
  error: any = null
  responseId: string | undefined

  constructor(private responses: boolean) {}

  push(chunk: Buffer): string[] {
    this.buffer += this.decoder.write(chunk)
    return this.frames()
  }

  end(): string[] {
    this.buffer += this.decoder.end()
    // A final data line need not be followed by a blank line.
    if (this.buffer.trim()) this.buffer += "\n\n"
    return this.frames()
  }

  private frames(): string[] {
    const out: string[] = []
    let boundary: RegExpExecArray | null
    while ((boundary = /\r?\n\r?\n/.exec(this.buffer))) {
      const event = this.buffer.slice(0, boundary.index)
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length)
      if (this.done) continue
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
      if (!data) continue // Heartbeats are emitted by the proxy, never inside a partial frame.
      if (data.trim() === "[DONE]") {
        this.terminal = true
        this.done = true
        if (this.hasPayload || this.error) out.push(...this.release(), "data: [DONE]\n\n")
        else this.held.push("data: [DONE]\n\n")
        continue
      }
      let obj: any
      try {
        obj = JSON.parse(data)
      } catch {
        throw new Error("上游返回了无法解析的 SSE 数据帧")
      }
      if (obj?.response?.id) this.responseId = obj.response.id
      const err = obj?.error ?? (obj?.type === "response.failed" ? obj.response?.error : null)
      if (err) {
        this.error = typeof err === "object" ? err : { message: String(err) }
        this.terminal = true
      }
      if (["response.completed", "response.incomplete", "response.failed"].includes(obj?.type)) {
        this.terminal = true
        if (obj.response?.output?.length || obj.type === "response.incomplete") this.hasPayload = true
      }
      if (obj?.type?.endsWith(".delta") && (obj.delta || obj.type.includes("function_call"))) this.hasPayload = true
      if (obj?.type === "response.output_item.added" && ["function_call", "tool_search_call"].includes(obj.item?.type))
        this.hasPayload = true
      let changed = false
      for (const choice of Array.isArray(obj?.choices) ? obj.choices : []) {
        if (typeof choice.finish_reason === "string" && choice.finish_reason) this.terminal = true
        const delta = choice.delta ?? {}
        if (
          choice.text ||
          delta.content ||
          delta.reasoning_content ||
          delta.refusal ||
          delta.tool_calls?.length ||
          delta.function_call
        )
          this.hasPayload = true
        for (const call of delta.tool_calls ?? []) {
          const key = `${choice.index ?? 0}:${call.index ?? 0}`
          const prev = this.tools.get(key) ?? { name: "", id: "" }
          if (typeof call.id === "string" && call.id) {
            if (call.id === prev.id) {
              delete call.id
              changed = true
            } else prev.id = call.id
          }
          const name = call.function?.name
          if (typeof name === "string" && name) {
            if (prev.name && name === prev.name) {
              delete call.function.name
              changed = true
            } else prev.name += name
          }
          this.tools.set(key, prev)
        }
      }
      const wire = changed ? `data: ${JSON.stringify(obj)}\n\n` : `${event}\n\n`
      if (this.hasPayload || this.error) out.push(...this.release(), wire)
      else {
        this.held.push(wire)
        this.heldBytes += Buffer.byteLength(wire)
        if (this.heldBytes > 65_536) throw new Error("上游零输出控制帧过多")
      }
    }
    return out
  }

  release(): string[] {
    const held = this.held
    this.held = []
    this.heldBytes = 0
    return held
  }

  failure(code: string, message: string): string {
    if (this.responses) {
      const response = {
        id: this.responseId,
        object: "response",
        status: "failed",
        output: [],
        error: { code, message, type: "server_error" },
      }
      return `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response })}\n\n`
    }
    return `data: ${JSON.stringify({ choices: [], error: { code, message, type: "server_error", status: 502 } })}\n\ndata: [DONE]\n\n`
  }
}

export function retryableStreamError(error: any): boolean {
  if (!error) return true
  const status = Number(error.status)
  const code = String(error.code ?? "").toUpperCase()
  if (
    [400, 401, 403, 404, 402].includes(status) ||
    /AUTH|CREDENTIAL|PERMISSION|MODEL_NOT_FOUND|INVALID_REQUEST/.test(code)
  )
    return false
  return (
    [408, 429, 500, 502, 503, 504].includes(status) ||
    /TRANSPORT|TIMEOUT|SERVER|INCOMPLETE|EMPTY_RESPONSE/.test(code) ||
    /temporarily unavailable|overloaded|暂无可用供应方|服务器内部错误|请稍后重试|connection reset|http\/2 stream/i.test(
      String(error.message ?? ""),
    )
  )
}
