import { describe, expect, test, vi } from "vitest"

import { startTestApp, TEST_ADMIN_KEY } from "./helpers.ts"

const state = {
  currentVersion: "0.1.16",
  proxy: "https://gh-proxy.com/",
  phase: "idle",
  updateAvailable: false,
}

function updateService() {
  return {
    status: vi.fn(async () => ({ ...state })),
    check: vi.fn(async () => ({ ...state, phase: "idle", message: "checked" })),
    apply: vi.fn(async () => ({ ...state, phase: "ready" })),
    saveProxy: vi.fn(async (proxy: string) => {
      if (proxy === "file:///tmp/proxy") throw new Error("代理地址只支持 HTTP(S)")
      return { ...state, proxy }
    }),
  }
}

describe("update admin API", () => {
  test("requires admin authentication, including case variants", async () => {
    const app = await startTestApp({ gatewayEnabled: false, updateService: updateService() })
    try {
      expect((await fetch(`${app.origin}/admin/update/api`)).status).toBe(401)
      expect((await fetch(`${app.origin}/ADMIN/UPDATE/API`)).status).toBe(401)
    } finally {
      await app.close()
    }
  })

  test("returns status and exposes the running version in health checks", async () => {
    const app = await startTestApp({ gatewayEnabled: false, updateService: updateService() })
    try {
      const response = await fetch(`${app.origin}/admin/update/api`, {
        headers: { authorization: `Bearer ${TEST_ADMIN_KEY}` },
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ currentVersion: "0.1.16", proxy: "https://gh-proxy.com/" })
      const health = await (await fetch(`${app.origin}/healthz`)).json()
      expect(health.version).toMatch(/^\d+\.\d+\.\d+/)
    } finally {
      await app.close()
    }
  })

  test("checks, applies and validates proxy settings", async () => {
    const service = updateService()
    const app = await startTestApp({ gatewayEnabled: false, updateService: service })
    const headers = { authorization: `Bearer ${TEST_ADMIN_KEY}`, "content-type": "application/json" }
    try {
      const checked = await fetch(`${app.origin}/admin/update/api/check`, { method: "POST", headers })
      expect(checked.status).toBe(200)
      expect(service.check).toHaveBeenCalledOnce()

      const applied = await fetch(`${app.origin}/admin/update/api/apply`, { method: "POST", headers })
      expect(applied.status).toBe(200)
      expect(service.apply).toHaveBeenCalledOnce()

      const invalid = await fetch(`${app.origin}/admin/update/api/proxy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ proxy: "file:///tmp/proxy" }),
      })
      expect(invalid.status).toBe(400)

      const saved = await fetch(`${app.origin}/admin/update/api/proxy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ proxy: "https://proxy.example.com" }),
      })
      expect(saved.status).toBe(200)
      expect(service.saveProxy).toHaveBeenCalledWith("https://proxy.example.com")
    } finally {
      await app.close()
    }
  })

  test("maps an in-progress update to HTTP 409", async () => {
    const service = updateService()
    service.apply.mockRejectedValue(new Error("已有更新任务正在进行"))
    const app = await startTestApp({ gatewayEnabled: false, updateService: service })
    try {
      const response = await fetch(`${app.origin}/admin/update/api/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_ADMIN_KEY}` },
      })
      expect(response.status).toBe(409)
    } finally {
      await app.close()
    }
  })
})
