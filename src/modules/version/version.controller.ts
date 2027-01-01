import express from "express"

import { sendJson } from "../../http/respond.ts"
import type { VersionService } from "./version.service.ts"

export function createVersionController({ service }: { service: VersionService }) {
  const router = express.Router()

  router.all("/", async (request: any, response: any) => {
    if ((request.method ?? "GET").toUpperCase() !== "GET") {
      sendJson(response, 405, { error: "Method Not Allowed" })
      return
    }
    const check = request.query.check === "1"
    const fresh = request.query.fresh === "1"
    sendJson(response, 200, await service.getStatus({ check, fresh }))
  })

  return { router }
}
