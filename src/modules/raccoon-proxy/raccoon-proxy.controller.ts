/** Raccoon (商汤) 代理池 REST 控制器（挂在 /admin/raccoon-proxy/api 下）。 */
import express from "express"

import { AppError } from "../../core/errors.ts"
import { sendJson } from "../../http/respond.ts"
import type { RaccoonProxyPoolService } from "./raccoon-proxy.service.ts"

function badRequest(message: string): never {
  throw new AppError(400, "invalid_request", message)
}

export function createRaccoonProxyController({ service }: { service: RaccoonProxyPoolService }) {
  const router = express.Router()
  router.use(express.json({ limit: "1mb", type: () => true }))

  /** 获取代理池完整配置、账号绑定与健康状态。 */
  router.get("/", async (_req, res) => {
    sendJson(res, 200, await service.getStatusAsync())
  })

  /** 更新代理池全局设置（开关 / 策略 / IP 不可用自动均衡 / 回退直连 / 冷却时长）。 */
  router.patch("/settings", async (req, res) => {
    const body = req.body ?? {}
    try {
      const status = await service.updateSettings({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(body.strategy !== undefined ? { strategy: body.strategy } : {}),
        ...(typeof body.fallbackDirect === "boolean" ? { fallbackDirect: body.fallbackDirect } : {}),
        ...(typeof body.rebalanceOnFailure === "boolean" ? { rebalanceOnFailure: body.rebalanceOnFailure } : {}),
        ...(body.cooldownMs !== undefined ? { cooldownMs: body.cooldownMs } : {}),
      })
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 设置或清空单个 Raccoon 账号绑定的代理 IP 列表。 */
  router.put("/bindings/:accountId", async (req, res) => {
    const body = req.body ?? {}
    const proxyIds = Array.isArray(body.proxyIds) ? body.proxyIds.map((id: any) => String(id)) : []
    try {
      const status = await service.setAccountBinding(req.params.accountId, proxyIds)
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 新增单个代理。 */
  router.post("/proxies", async (req, res) => {
    const body = req.body ?? {}
    if (typeof body.url !== "string" || !body.url.trim()) badRequest("代理地址不能为空")
    try {
      const result = await service.addProxy({
        url: body.url,
        name: typeof body.name === "string" ? body.name : "",
        enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      })
      sendJson(res, 201, result)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 批量导入多行代理。 */
  router.post("/proxies/import", async (req, res) => {
    const body = req.body ?? {}
    if (typeof body.text !== "string") badRequest("请提供要导入的代理文本")
    const result = await service.importProxies(body.text)
    sendJson(res, 200, result)
  })

  /** 批量测试所有已启用代理。 */
  router.post("/proxies/test-all", async (_req, res) => {
    const results = await service.testAllProxies()
    sendJson(res, 200, { results, status: service.getStatus() })
  })

  /** 重置所有或指定代理的冷却与健康计数。 */
  router.post("/health/reset", (req, res) => {
    const id = typeof req.body?.id === "string" && req.body.id.trim() ? req.body.id.trim() : undefined
    sendJson(res, 200, service.resetHealth(id))
  })

  /** 更新单个代理（地址 / 备注 / 启停）。 */
  router.patch("/proxies/:id", async (req, res) => {
    const body = req.body ?? {}
    try {
      const status = await service.updateProxy(req.params.id, {
        ...(typeof body.url === "string" ? { url: body.url } : {}),
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      })
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 删除单个代理。 */
  router.delete("/proxies/:id", async (req, res) => {
    try {
      const status = await service.deleteProxy(req.params.id)
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 测试单个代理连通性。 */
  router.post("/proxies/:id/test", async (req, res) => {
    try {
      const result = await service.testProxy(req.params.id)
      sendJson(res, 200, { result, status: service.getStatus() })
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  return { router }
}
