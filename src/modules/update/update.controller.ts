import express from "express"

import { AppError } from "../../core/errors.ts"
import { sendJson } from "../../http/respond.ts"

function mapError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes("正在进行")) throw new AppError(409, "update_in_progress", message)
  if (message.includes("代理")) throw new AppError(400, "invalid_update_proxy", message)
  throw error
}

export function createUpdateController({ service }: { service: any }) {
  const router = express.Router()
  router.use(express.json({ limit: "16kb", type: () => true }))

  router.get("/", async (_request, response) => {
    sendJson(response, 200, await service.status())
  })

  router.post("/check", async (_request, response) => {
    try {
      sendJson(response, 200, await service.check())
    } catch (error) {
      mapError(error)
    }
  })

  router.post("/apply", async (_request, response) => {
    try {
      sendJson(response, 200, await service.apply())
    } catch (error) {
      mapError(error)
    }
  })

  // ── 上游轨：单独更新 dsh-providers-hub 依赖 ──
  router.get("/upstream", async (_request, response) => {
    sendJson(response, 200, await service.statusUpstream())
  })

  router.post("/upstream/check", async (_request, response) => {
    try {
      sendJson(response, 200, await service.checkUpstream())
    } catch (error) {
      mapError(error)
    }
  })

  router.post("/upstream/apply", async (_request, response) => {
    try {
      sendJson(response, 200, await service.applyUpstream())
    } catch (error) {
      mapError(error)
    }
  })

  router.put("/proxy", async (request, response) => {
    if (typeof request.body?.proxy !== "string") throw new AppError(400, "invalid_update_proxy", "代理地址必须是字符串")
    try {
      sendJson(response, 200, await service.saveProxy(request.body.proxy))
    } catch (error) {
      mapError(error)
    }
  })

  // 应用轨：设置跟随的 fork 分支
  router.put("/branch", async (request, response) => {
    if (typeof request.body?.branch !== "string") throw new AppError(400, "invalid_update_branch", "分支名必须是字符串")
    try {
      sendJson(response, 200, await service.saveBranch(request.body.branch))
    } catch (error) {
      mapError(error)
    }
  })

  return { router }
}
