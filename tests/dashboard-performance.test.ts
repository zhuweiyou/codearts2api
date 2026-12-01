import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { beforeEach, expect, test, vi } from "vite-plus/test"

const { readJsonlCalls, readJsonlStats } = vi.hoisted(() => ({
  readJsonlCalls: vi.fn(),
  readJsonlStats: { active: 0, max: 0 },
}))

beforeEach(() => {
  readJsonlCalls.mockClear()
  readJsonlStats.active = 0
  readJsonlStats.max = 0
})

vi.mock("../src/core/fs-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/fs-store")>()
  return {
    ...actual,
    readJsonl: async (file: string) => {
      readJsonlCalls(file)
      readJsonlStats.active += 1
      readJsonlStats.max = Math.max(readJsonlStats.max, readJsonlStats.active)
      try {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return await actual.readJsonl(file)
      } finally {
        readJsonlStats.active -= 1
      }
    },
  }
})

import { utc8Day } from "../src/core/day.ts"
import { createDashboard } from "../src/modules/dashboard/dashboard.service.ts"

test("总览用量只读取 14 天窗口内的日志文件", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dashboard-window-"))
  const today = utc8Day()
  try {
    const usageDir = join(home, "caller-usage")
    await mkdir(usageDir, { recursive: true })
    await writeFile(join(usageDir, today + ".jsonl"), JSON.stringify({ model: "current", status: 200 }) + "\n")
    await writeFile(join(usageDir, "2000-01-01.jsonl"), JSON.stringify({ model: "old", status: 200 }) + "\n")
    readJsonlCalls.mockClear()

    const dashboard = createDashboard({ dataDir: home, rpc: async () => ({}), gateway: () => ({}) })
    const snapshot = await dashboard.snapshot()

    const files = readJsonlCalls.mock.calls.map(([file]) => basename(String(file)))
    expect(files).toContain(today + ".jsonl")
    expect(files).not.toContain("2000-01-01.jsonl")
    expect(snapshot.usage.today.requests).toBe(1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("总览用量日志并行读取，避免逐日等待", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dashboard-reads-"))
  try {
    const usageDir = join(home, "caller-usage")
    await mkdir(usageDir, { recursive: true })
    for (let i = 0; i < 3; i++) {
      const day = utc8Day(new Date(Date.now() - i * 86400000))
      await writeFile(join(usageDir, day + ".jsonl"), JSON.stringify({ model: "m" + i, status: 200 }) + "\n")
    }

    const dashboard = createDashboard({ dataDir: home, rpc: async () => ({}), gateway: () => ({}) })
    await dashboard.snapshot()

    expect(readJsonlStats.max).toBeGreaterThan(1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("总览余额查询最多并发 4 路，避免渠道串行等待", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dashboard-balance-"))
  const providers = ["p1", "p2", "p3", "p4", "p5", "p6"]
  let active = 0
  let maxActive = 0
  try {
    await mkdir(join(home, "jet-hub"), { recursive: true })
    await writeFile(
      join(home, "jet-hub", "state.json"),
      JSON.stringify({ accounts: providers.map((provider) => ({ id: provider, provider, enabled: true })) }),
    )

    const dashboard = createDashboard({
      dataDir: home,
      gateway: () => ({}),
      rpc: async (method) => {
        if (method !== "credits.balances") return { models: [] }
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 20))
        active -= 1
        return { accounts: [] }
      },
    })
    const snapshot = await dashboard.snapshot({ fresh: true })

    expect(maxActive).toBeGreaterThan(1)
    expect(maxActive).toBeLessThanOrEqual(4)
    expect(Object.keys(snapshot.balances).sort()).toEqual(providers)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("总览模型目录为空时回落 gateway.getEnabled", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dashboard-models-"))
  const gatewayModels = [{ id: "gateway-only-model" }]
  const rpc = vi.fn(async (method: string) => (method === "gateway.getEnabled" ? { models: gatewayModels } : {}))
  try {
    await mkdir(join(home, "jet-hub"), { recursive: true })
    await writeFile(join(home, "jet-hub", "model-catalog.json"), JSON.stringify([]), "utf8")

    const dashboard = createDashboard({ dataDir: home, rpc, gateway: () => ({}) })
    const snapshot = await dashboard.snapshot()

    expect(snapshot.models).toEqual(gatewayModels)
    expect(rpc).toHaveBeenCalledWith("gateway.getEnabled", {})
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
