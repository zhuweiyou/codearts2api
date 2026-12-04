/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

import { recordAccountOrder, recordCreditsResult, resetCreditsStaleForTest } from "../web/api/credits-stale"
import { CreditsStaleBadge } from "../web/pages/channels/CreditsStaleBadge"
import { RaccoonProxyPool } from "../web/pages/channels/RaccoonProxyPool"

const initialPool = {
  enabled: false,
  strategy: "account-balanced",
  fallbackDirect: true,
  rebalanceOnFailure: true,
  cooldownMs: 60_000,
  summary: { total: 0, enabled: 0, healthy: 0 },
  proxies: [],
  accounts: [],
}

beforeEach(() => {
  resetCreditsStaleForTest()
  vi.restoreAllMocks()
})

afterEach(() => {
  cleanup()
})

test("RaccoonProxyPool 仅在选中 raccoon 时显示代理池按钮并支持弹窗添加代理", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/admin/raccoon-proxy/api/") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(initialPool), { status: 200 })
    }
    if (url.endsWith("/admin/raccoon-proxy/api/proxies") && init?.method === "POST") {
      const nextStatus = {
        ...initialPool,
        summary: { total: 1, enabled: 1, healthy: 1 },
        proxies: [
          {
            id: "p1",
            url: "http://127.0.0.1:7890",
            name: "本地代理",
            enabled: true,
            createdAt: new Date().toISOString(),
            healthy: true,
            cooldownLeftMs: 0,
            consecutiveFailures: 0,
            successCount: 0,
            failureCount: 0,
            lastLatencyMs: null,
            lastCheckedAt: null,
            lastError: null,
          },
        ],
      }
      return new Response(JSON.stringify({ entry: nextStatus.proxies[0], status: nextStatus }), { status: 201 })
    }
    return new Response(JSON.stringify(initialPool), { status: 200 })
  })
  vi.stubGlobal("fetch", fetchMock)

  await act(async () => {
    render(
      <div>
        <div className="dim-jh-providerRow" data-provider="raccoon">
          <button type="button" className="dim-jh-provider" aria-selected="true">
            Raccoon (商汤)
          </button>
        </div>
        <main className="dim-jh-panel">
          <span className="dim-jh-channelModelActions">
            <button type="button">模型</button>
          </span>
        </main>
        <RaccoonProxyPool />
      </div>,
    )
  })

  const trigger = await screen.findByRole("button", { name: "Raccoon 代理池设置" })
  assert.ok(trigger)

  await act(async () => {
    fireEvent.click(trigger)
  })

  assert.ok(screen.getByRole("dialog", { name: "Raccoon (商汤) 代理池" }))
  const urlInput = screen.getByPlaceholderText(/socks5h/i)
  const nameInput = screen.getByPlaceholderText("备注（可选）")
  await act(async () => {
    fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:7890" } })
    fireEvent.change(nameInput, { target: { value: "本地代理" } })
    fireEvent.click(screen.getByRole("button", { name: "添加" }))
  })

  assert.ok(await screen.findByText("http://127.0.0.1:7890"))
  assert.ok(screen.getByText("本地代理"))
})

test("CreditsStaleBadge 在积分查询失败回退缓存时于积分后追加括号提示，恢复后自动清除", async () => {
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
              <span className="dim-jh-accountName">RaccoonAva (1100)</span>
              <dd className="dim-jh-creditValue" title="3000 积分">
                <strong className="dim-jh-creditTotal">3,000</strong>
              </dd>
            </div>
          </div>
        </main>
        <CreditsStaleBadge />
      </div>,
    )
  })

  await act(async () => {
    recordAccountOrder("raccoon", [{ id: "acc-1", nickname: "RaccoonAva (1100)" }])
    recordCreditsResult("raccoon", [
      {
        accountId: "acc-1",
        nickname: "RaccoonAva (1100)",
        balance: { total: 3000 },
        staleError: "上游超时",
        cachedAt: Date.now() - 120_000,
      },
    ])
  })

  const badge = await screen.findByText("（积分查询失败）")
  assert.ok(badge)
  const dd = document.querySelector<HTMLElement>("dd.dim-jh-creditValue")
  assert.ok(dd?.title.includes("积分查询失败：上游超时"))

  // 恢复成功后自动移除提示
  await act(async () => {
    recordCreditsResult("raccoon", [{ accountId: "acc-1", nickname: "RaccoonAva (1100)", balance: { total: 2900 } }])
  })
  assert.equal(screen.queryByText("（积分查询失败）"), null)
  assert.equal(dd?.title, "3000 积分")
})
