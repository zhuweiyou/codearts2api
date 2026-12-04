/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

import { aggregateAccountTokens } from "../src/modules/dashboard/account-tokens.ts"
import { recordAccountOrder, resetCreditsStaleForTest } from "../web/api/credits-stale"
import { AccountTokenUsage } from "../web/pages/channels/AccountTokenUsage"
import { fmtTokensM } from "../web/pages/overview/format"

beforeEach(() => {
  resetCreditsStaleForTest()
  vi.restoreAllMocks()
})

afterEach(() => {
  cleanup()
})

test("fmtTokensM 正确格式化 M 级 token 数量", () => {
  assert.equal(fmtTokensM(0), "0M")
  assert.equal(fmtTokensM(5_000), "<0.01M")
  assert.equal(fmtTokensM(1_250_000), "1.25M")
  assert.equal(fmtTokensM(12_400_000), "12.4M")
  assert.equal(fmtTokensM(1_250_000_000), "1250M")
})

test("aggregateAccountTokens 准确按 1/7/30 天汇总并跳过聚合层与超期数据", () => {
  const doc = {
    days: {
      // 今日（in 1d, 7d, 30d）
      "2026-12-04": {
        "gateway|raccoon|acc-1|sn-glm-5-3": { inputTokens: 500_000, cacheReadTokens: 700_000, outputTokens: 300_000 },
        // 聚合层记录必须跳过，避免双计
        "gateway|aggregate||auto": { inputTokens: 500_000, cacheReadTokens: 700_000, outputTokens: 300_000 },
      },
      // 3 天前（in 7d, 30d）
      "2026-12-01": {
        "gateway|raccoon|acc-1|sn-glm-5-3": {
          inputTokens: 2_000_000,
          cacheReadTokens: 2_500_000,
          outputTokens: 500_000,
        },
      },
      // 20 天前（仅 in 30d）
      "2026-11-14": {
        "direct|raccoon|acc-1|sn-kimi": { inputTokens: 8_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 },
      },
      // 35 天前（超出 30d，不计入）
      "2026-10-30": {
        "direct|raccoon|acc-1|sn-kimi": { inputTokens: 99_000_000, cacheReadTokens: 0, outputTokens: 0 },
      },
    },
  }

  const summary = aggregateAccountTokens(doc, "2026-12-04")
  assert.deepEqual(summary.accounts["acc-1"], {
    d1: 1_500_000,
    d7: 6_500_000,
    d30: 16_500_000,
  })
  assert.deepEqual(summary.byProvider.raccoon["acc-1"], {
    d1: 1_500_000,
    d7: 6_500_000,
    d30: 16_500_000,
  })
})

test("AccountTokenUsage 在账号卡片名称后渲染 1天 / 7天 / 30天 M 级用量", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            today: "2026-12-04",
            accounts: {
              "acc-1": { d1: 1_500_000, d7: 6_500_000, d30: 16_500_000 },
            },
          }),
          { status: 200 },
        ),
    ),
  )

  recordAccountOrder("raccoon", [{ id: "acc-1", nickname: "RaccoonAva (1100)" }])

  await act(async () => {
    render(
      <div>
        <div className="dim-jh-providerRow" data-provider="raccoon">
          <button type="button" className="dim-jh-provider" aria-selected="true">
            Raccoon (商汤)
          </button>
        </div>
        <main className="dim-jh-panel">
          <div className="dim-jh-accountList">
            <div className="dim-jh-accountCard">
              <div className="dim-jh-accountTop">
                <span className="dim-jh-accountName">RaccoonAva (1100)</span>
                <span className="dim-jh-accountTag">已启用</span>
              </div>
            </div>
          </div>
        </main>
        <AccountTokenUsage />
      </div>,
    )
  })

  const badge = await screen.findByText("1天 1.50M · 7天 6.50M · 30天 16.5M")
  assert.ok(badge)
  assert.match(badge.getAttribute("title") ?? "", /1,500,000 tokens/)
})
