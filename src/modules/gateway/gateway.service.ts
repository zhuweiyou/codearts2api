/** 网关状态与目标地址解析（服务层，供 /healthz 与 /v1 反代使用）。 */
import { AGGREGATE_PROVIDERS, JET_HUB_PATH, rpcEnvelope } from "../../core/upstream.ts"

const TARGET_TTL_MS = 5_000

/** 读网关状态；失败返回 null。 */
export async function readGatewayState(host: any) {
  try {
    const route = host.routes.get(JET_HUB_PATH)
    if (route === undefined) return null
    const web = await route.fetch(
      new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcEnvelope("gateway.getEnabled", {}, "healthz")),
      }),
    )
    const parsed = await web.json()
    const value = parsed?.result?.value
    if (value === undefined) return null
    return {
      enabled: value.enabled,
      running: value.running,
      blockedByEnv: value.blockedByEnv,
      address: value.address,
      modelsSource: value.modelsSource,
      modelCount: Array.isArray(value.models) ? value.models.length : 0,
    }
  } catch {
    return null
  }
}

/** 已注册的 llm provider id（读不到就空数组）。 */
export function providerIds(host: any) {
  try {
    const llm = host.ctx.get("llm")
    const listed = llm?.listProviders?.()
    return Array.isArray(listed) ? listed.map((entry: any) => entry.id) : []
  } catch {
    return []
  }
}

/** 只读渠道目录可见性；接口不可用时保留原始目录。 */
export async function readModelVisibility(host: any, providers: string[]) {
  const ids = [...new Set(providers.filter((id) => typeof id === "string" && id !== ""))]
  if (ids.length === 0) return null
  try {
    const route = host.routes.get(JET_HUB_PATH)
    if (route === undefined) return null
    const web = await route.fetch(
      new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcEnvelope("gateway.modelVisibility", { providers: ids }, "model-visibility")),
      }),
    )
    const parsed = await web.json()
    const visibility = parsed?.result?.value?.visibility
    if (!Array.isArray(visibility)) return null
    const result = new Map<string, boolean>()
    for (const entry of visibility) {
      if (typeof entry?.provider !== "string" || typeof entry?.visible !== "boolean") return null
      result.set(entry.provider, entry.visible)
    }
    return result
  } catch {
    return null
  }
}

/** 仅隐藏确认没有启用账号的渠道；未知渠道与限流不影响可见性。 */
export function filterGatewayModels(payload: any, visibility: Map<string, boolean> | null) {
  if (visibility === null || visibility.size === 0 || !Array.isArray(payload?.data)) return payload
  const providerOf = (model: any) => {
    const id = model?.id
    if (typeof id !== "string") return undefined
    const slash = id.indexOf("/")
    return slash < 0 ? id : id.slice(0, slash)
  }
  const directVisible = payload.data.some((model: any) => {
    const provider = providerOf(model)
    return provider !== undefined && !AGGREGATE_PROVIDERS.has(provider) && visibility.get(provider) !== false
  })
  return {
    ...payload,
    data: payload.data.filter((model: any) => {
      const provider = providerOf(model)
      if (provider === undefined || provider === "") return true
      if (AGGREGATE_PROVIDERS.has(provider)) return directVisible
      return visibility.get(provider) !== false
    }),
  }
}

/** 网关目标地址（优先取上游实际监听地址，其次 DSH_OPENAI_GATEWAY_PORT/8326），带 5s 缓存。 */
export function createGatewayTargetResolver({ host }: { host: any }) {
  let cache: { at: number; host?: string; port?: number } = { at: 0 }
  return async function resolveGatewayTarget() {
    if (Date.now() - cache.at < TARGET_TTL_MS) return cache
    let resolved: { host: string; port: number }
    const state = await readGatewayState(host).catch(() => null)
    if (state?.address?.port !== undefined) {
      resolved = { host: state.address.host, port: state.address.port }
    } else {
      const raw = process.env.DSH_OPENAI_GATEWAY_PORT
      const port = raw === undefined || raw.trim() === "" ? 8326 : Number.parseInt(raw, 10)
      resolved = { host: "127.0.0.1", port: Number.isInteger(port) ? port : 8326 }
    }
    cache = { at: Date.now(), ...resolved }
    return cache
  }
}
