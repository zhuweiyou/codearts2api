/** 模型费率展示（/v1/models 的后处理，不改变真实路由 ID 的语义）。 */

/** 与上游 parseModelRoute 的剥离规则保持逐字一致，避免展示与路由分叉。 */
const RATE_TAIL = /(?:\s·\s*((?:最低\s*)?(?:免费|x\d+(?:\.\d+)?(?:\s*→\s*x?\d+(?:\.\d+)?)?)))$/
const TIMES_RATE = /(?:\s*×\s*(\d+(?:\.\d+)?(?:\s*→\s*x?\d+(?:\.\d+)?)?))$/

function matchRate(text: string): { label: string; index: number } | undefined {
  const dot = RATE_TAIL.exec(text)
  if (dot !== null) return { label: dot[1]!, index: dot.index }
  const times = TIMES_RATE.exec(text)
  if (times !== null) return { label: `x${times[1]}`, index: times.index }
  return undefined
}

/** 从模型展示名末尾提取费率标签；没有可识别费率时返回 undefined。 */
export function modelRateLabelOf(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined
  return matchRate(name.trim())?.label.replace(/×/g, "x")
}

/** 去掉展示用费率后缀，得到真正可路由的模型 ID。 */
export function stripModelRate(id: string): string {
  const match = matchRate(id.trim())
  if (match === undefined) return id
  return id.slice(0, match.index).trimEnd()
}

/**
 * 给 `/v1/models` 的条目追加展示费率。
 *
 * - 已有 `canonical_id` 的条目按其值还原，保证重复执行幂等；
 * - 费率只从上游已下发的名称后缀读取，读不到就保持原样，绝不猜测；
 * - `id` 带上费率方便客户端直接展示，`canonical_id` 始终保留真实调用 ID。
 */
export function decorateGatewayModels(payload: any) {
  if (!Array.isArray(payload?.data)) return payload
  return {
    ...payload,
    data: payload.data.map((model: any) => {
      if (model === null || typeof model !== "object") return model
      const canonical =
        typeof model.canonical_id === "string" && model.canonical_id.length > 0
          ? model.canonical_id
          : typeof model.id === "string"
            ? stripModelRate(model.id)
            : undefined
      if (canonical === undefined) return model
      const rate = modelRateLabelOf(model.name) ?? modelRateLabelOf(model.id)
      if (rate === undefined) return model
      const name =
        typeof model.name === "string" && modelRateLabelOf(model.name) === undefined
          ? `${model.name} · ${rate}`
          : model.name
      return {
        ...model,
        id: `${canonical} · ${rate}`,
        name,
        canonical_id: canonical,
        rate,
      }
    }),
  }
}
