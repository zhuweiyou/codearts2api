/** 请求体读取（带上限）。登录表单用更小的上限。 */

/** 请求体上限，与插件网关同值（16MB）。 */
export const BODY_LIMIT = 16 * 1024 * 1024

/** 把 node req 读成 Buffer（带上限，超限即断）。 */
export function readBody(request: any, limit = BODY_LIMIT): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error("request body too large"))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("error", reject)
    request.on("end", () => resolve(Buffer.concat(chunks)))
  })
}

/** 管理端 JSON 请求体上限（备注/配置等小负载）。 */
export const JSON_BODY_LIMIT = 64 * 1024

/**
 * 极简 JSON body 解析中间件。
 *
 * ⚠️ 本服务**没有** `express.json()`：上游 RPC 走的是自带的信封转发，我们自己的
 * 管理端 POST 若直接读 `request.body` 会永远是 `undefined`（表现为「参数不合法」）。
 * 这里按需解析 JSON（非 JSON / 空体则跳过），挂在我们自己的 adminApi 上。
 */
export function jsonBody(limit = JSON_BODY_LIMIT) {
  return async (request: any, response: any, next: any) => {
    try {
      const type = String(request.headers?.["content-type"] ?? "")
      if (!type.includes("application/json")) {
        next()
        return
      }
      const raw = await readBody(request, limit)
      const text = raw.toString("utf8").trim()
      request.body = text.length === 0 ? {} : JSON.parse(text)
      next()
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : String(error) })
    }
  }
}
