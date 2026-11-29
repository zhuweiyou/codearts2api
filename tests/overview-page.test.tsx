/** @vitest-environment jsdom */
import assert from "node:assert/strict"

import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

const { hookState } = vi.hoisted(() => ({ hookState: { current: {} as any } }))
vi.mock("../web/hooks/useOverviewData", () => ({ useOverviewData: () => hookState.current }))

import Overview from "../web/pages/overview/index"
import overviewStyles from "../web/pages/overview/index.module.less"

function snapshot() {
  return {
    generatedAt: new Date().toISOString(),
    gateway: { ok: true, gateway: { address: { port: 8080 }, modelCount: 0 }, providers: [] },
    accounts: [
      {
        id: "acc-1",
        provider: "codearts",
        nickname: "主账号",
        enabled: true,
        expiresAt: Date.now() + 86400000,
        expiryText: "1 天",
        rateLimited: 0,
      },
    ],
    balances: {
      codearts: {
        accounts: [
          { accountId: "acc-1", balance: { total: 10, packages: [{ name: "测试包", total: 10, remaining: 5 }] } },
        ],
      },
    },
    models: [],
    usage: {
      today: { date: "2026-11-29", requests: 0, ok: 0, errors: 0, inTokens: 0, outTokens: 0, models: {} },
      days: [],
    },
    ledger: [],
    credits: {
      packages: [],
      units: [],
      providers: [],
      expiry: { d7: [], d30: [], later: [], never: [], expired: [], undatedExpiring: [] },
    },
    checkin: null,
    callers: { keys: 0, groups: 0 },
  }
}

beforeEach(() => {
  hookState.current = {
    snapshot: snapshot(),
    summary: "快照",
    error: null,
    busy: false,
    refreshing: false,
    refresh: vi.fn(),
  }
})

afterEach(cleanup)

test("首次加载显示可识别的总览骨架状态", () => {
  hookState.current.snapshot = null
  hookState.current.refreshing = true
  render(<Overview />)
  assert.ok(screen.getByRole("status", { name: "总览加载状态" }))
})

test("核心指标排在异常提醒之前", () => {
  const data = snapshot()
  data.gateway.ok = false
  hookState.current.snapshot = data
  render(<Overview />)
  const gateway = screen.getByRole("heading", { name: "网关状态", level: 2 })
  const alerts = screen.getByRole("heading", { name: "需要关注", level: 2 })
  assert.ok(gateway.compareDocumentPosition(alerts) & Node.DOCUMENT_POSITION_FOLLOWING)
})

test("分区标题使用标题语义，账号表不再重复展示积分包明细", () => {
  render(<Overview />)
  assert.ok(screen.getByRole("heading", { name: "网关状态", level: 2 }))
  assert.equal(screen.queryByRole("columnheader", { name: /积分包/ }), null)
})

test("宽表分区直接占满总览网格，避免落入窄侧栏", () => {
  render(<Overview />)
  for (const name of ["渠道账号与余额", "积分收支", "模型分布"]) {
    const section = screen.getByRole("heading", { name, level: 2 }).parentElement
    assert.ok(section?.parentElement?.classList.contains(overviewStyles.body))
  }
})

test("渠道余额查询失败时在对应账号行显示错误", () => {
  const data = snapshot()
  data.balances = { codearts: { error: "余额接口超时" } }
  hookState.current.snapshot = data
  render(<Overview />)
  assert.ok(screen.getByText("余额接口超时"))
})

test("后台刷新保留快照并显示轻量状态，不重复播报", () => {
  hookState.current.refreshing = true
  render(<Overview />)
  assert.ok(screen.getByText("后台刷新中"))
  assert.ok(screen.queryByRole("status", { name: "总览刷新状态" }) === null)
  assert.ok(screen.getByRole("heading", { name: "网关状态", level: 2 }))
})

test("网关主动停用时不显示服务异常提醒", () => {
  const data = snapshot()
  data.gateway.ok = false
  data.gateway.gateway.enabled = false
  hookState.current.snapshot = data
  render(<Overview />)
  assert.ok(screen.queryByText(/网关服务异常/) === null)
  assert.ok(screen.queryByRole("heading", { name: "需要关注", level: 2 }) === null)
})

test("网关异常、账号过期与临期积分会集中提醒", () => {
  const data = snapshot()
  data.gateway.ok = false
  data.accounts[0].expiresAt = Date.now() - 1000
  data.accounts[0].expiryText = "已过期"
  data.credits.expiry.d7 = [{ provider: "codearts", name: "测试包", remaining: 5 }]
  hookState.current.snapshot = data
  render(<Overview />)
  assert.ok(screen.getByText(/网关服务异常/))
  assert.ok(screen.getByText(/1 个账号凭据已过期/))
  assert.ok(screen.getByText(/1 个积分包将在 7 天内到期/))
})
