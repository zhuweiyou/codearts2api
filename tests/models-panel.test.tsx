/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

import { ModelsPanel } from "../web/pages/channels/ModelsPanel"

beforeEach(() => {
  document.body.innerHTML = `
    <div class="dim-jh-providerRow" data-provider="codearts">
      <button class="dim-jh-provider" aria-selected="true">
        <span class="dim-jh-providerLabel"><strong>CodeArts</strong></span>
      </button>
    </div>
  `
  vi.useFakeTimers()
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ models: [], counts: { total: 0, usable: 0, partial: 0, limited: 0, off: 0, dead: 0 } }),
    })),
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

function response(id: string) {
  return {
    ok: true,
    json: async () => ({
      models: [{ id, name: id, state: "ok", disabled: false }],
      counts: { total: 1, usable: 1, partial: 0, limited: 0, off: 0, dead: 0 },
    }),
  } as Response
}

test("隐藏模型面板时取消仍在进行的请求", async () => {
  let signal: AbortSignal | undefined
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal as AbortSignal
      return new Promise(() => {})
    }),
  )

  const view = render(<ModelsPanel />)
  await act(async () => {})
  assert.ok(signal)

  view.rerender(<ModelsPanel active={false} />)
  assert.equal(signal?.aborted, true)
})

test("同一渠道重新显示后，旧请求不能覆盖新数据", async () => {
  const pending: ((value: Response) => void)[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve))),
  )

  const view = render(<ModelsPanel />)
  view.rerender(<ModelsPanel active={false} />)
  view.rerender(<ModelsPanel />)
  assert.equal(pending.length, 2)

  await act(async () => pending[1](response("new-model")))
  assert.ok(view.container.querySelector('[data-model="new-model"]'))
  await act(async () => pending[0](response("old-model")))
  assert.ok(view.container.querySelector('[data-model="new-model"]'))
  assert.equal(view.container.querySelector('[data-model="old-model"]'), null)
})

test("隐藏期间完成的模型开关不再触发刷新请求", async () => {
  let resolvePatch: (value: Response) => void = () => {}
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(response("initial-model"))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolvePatch = resolve)))
  vi.stubGlobal("fetch", fetchMock)

  const view = render(<ModelsPanel />)
  await act(async () => {})
  fireEvent.click(view.getByRole("switch", { name: "initial-model 是否启用" }))
  view.rerender(<ModelsPanel active={false} />)
  await act(async () => resolvePatch(response("patched")))

  assert.equal(fetchMock.mock.calls.length, 2)
})

test("隐藏面板后旧开关请求失败不显示错误", async () => {
  let resolvePatch: (value: Response) => void = () => {}
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(response("initial-model"))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolvePatch = resolve)))
  vi.stubGlobal("fetch", fetchMock)

  const view = render(<ModelsPanel />)
  await act(async () => {})
  fireEvent.click(view.getByRole("switch", { name: "initial-model 是否启用" }))
  view.rerender(<ModelsPanel active={false} />)
  await act(async () => resolvePatch({ ok: false, json: async () => ({ error: "旧请求失败" }) } as Response))

  assert.ok(view.queryByText("旧请求失败") === null)
})

test("模型面板隐藏时不请求、不轮询，重新显示后恢复", async () => {
  const fetchMock = vi.mocked(fetch)
  const view = render(<ModelsPanel active={false} />)
  await act(async () => {})
  assert.equal(fetchMock.mock.calls.length, 0)

  view.rerender(<ModelsPanel active />)
  await act(async () => {})
  assert.equal(fetchMock.mock.calls.length, 1)

  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000)
  })
  assert.equal(fetchMock.mock.calls.length, 2)

  view.rerender(<ModelsPanel active={false} />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60000)
  })
  assert.equal(fetchMock.mock.calls.length, 2)

  view.rerender(<ModelsPanel active />)
  await act(async () => {})
  assert.equal(fetchMock.mock.calls.length, 3)
})

test("会员专享模型带原因备注，并可在「会员专享」筛选中单独列出", async () => {
  const models = [
    {
      id: "qwen4-max",
      name: "Qwen4-Max · 需订阅 · x0.71",
      description: "限时四折\n该模型仅限有效订阅用户使用",
      state: "ok",
      disabled: false,
      enabledAccounts: 1,
      usableAccounts: 1,
    },
    {
      id: "desc-only",
      name: "desc-only",
      description: "该模型仅限会员使用",
      state: "ok",
      disabled: false,
      enabledAccounts: 1,
      usableAccounts: 1,
    },
    {
      id: "upgrade-hint",
      name: "Qwen4-Max",
      description: "因资源有限，暂时仅限 Lite, Pro, Pro+, Ultra, Express 用户使用，升级后即可解锁。",
      state: "ok",
      disabled: false,
      enabledAccounts: 1,
      usableAccounts: 1,
    },
    {
      id: "buddy-pro",
      name: "GPT-6 Astra · Pro Only",
      description: "该模型仅限 Pro Only 套餐会员使用",
      state: "ok",
      disabled: false,
      enabledAccounts: 1,
      usableAccounts: 1,
    },
    { id: "plain", name: "plain", state: "ok", disabled: false, enabledAccounts: 1, usableAccounts: 1 },
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ models, counts: { total: 5, usable: 5, partial: 0, limited: 0, off: 0, dead: 0 } }),
    })),
  )

  const view = render(<ModelsPanel />)
  await act(async () => {})

  const memberRow = view.container.querySelector('[data-model="qwen4-max"]')!
  assert.equal(memberRow.getAttribute("data-member"), "true")
  const badge = Array.from(memberRow.querySelectorAll("span")).find((el) => el.textContent === "会员专享")
  assert.ok(badge)
  assert.equal(badge.getAttribute("title"), "该模型仅限有效订阅用户使用")
  assert.equal(view.container.querySelector('[data-model="desc-only"]')?.getAttribute("data-member"), "true")
  const upgradeRow = view.container.querySelector('[data-model="upgrade-hint"]')!
  assert.equal(upgradeRow.getAttribute("data-member"), "true")
  const upgradeBadge = Array.from(upgradeRow.querySelectorAll("span")).find((el) => el.textContent === "会员专享")
  assert.equal(
    upgradeBadge?.getAttribute("title"),
    "因资源有限，暂时仅限 Lite, Pro, Pro+, Ultra, Express 用户使用，升级后即可解锁。",
  )
  assert.equal(view.container.querySelector('[data-model="buddy-pro"]')?.getAttribute("data-member"), "true")
  assert.equal(view.container.querySelector('[data-model="plain"]')?.getAttribute("data-member"), null)

  fireEvent.click(view.getByRole("button", { name: /会员专享/ }))
  await act(async () => {})
  assert.ok(view.container.querySelector('[data-model="qwen4-max"]'))
  assert.ok(view.container.querySelector('[data-model="desc-only"]'))
  assert.ok(view.container.querySelector('[data-model="upgrade-hint"]'))
  assert.ok(view.container.querySelector('[data-model="buddy-pro"]'))
  assert.equal(view.container.querySelector('[data-model="plain"]'), null)
})

test("会员识别排除否定与营销文案，覆盖 AgnesCode 与名称后缀", async () => {
  const model = (id: string, name: string, description?: string) => ({
    id,
    name,
    ...(description ? { description } : {}),
    state: "ok",
    disabled: false,
    enabledAccounts: 1,
    usableAccounts: 1,
  })
  const models = [
    model("neg-sub", "neg-sub", "无需订阅，所有用户均可免费使用"),
    model("neg-member", "neg-member", "无需开通会员即可使用"),
    model("neg-only", "neg-only", "仅限非会员用户使用"),
    model("english-no", "english-no", "This model does not require a subscription."),
    model("upgrade-client", "upgrade-client", "升级客户端解锁新功能"),
    model("discount", "discount", "会员专享 8 折，非会员可原价使用"),
    model("agnescode", "AgnesCode-Pro", "需要 Pro / Ultra 订阅；免费档请求会被上游 403（subscription_required）"),
    model("name-only", "NameOnly · 需订阅 · x1"),
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ models, counts: { total: 8, usable: 8, partial: 0, limited: 0, off: 0, dead: 0 } }),
    })),
  )

  const view = render(<ModelsPanel />)
  await act(async () => {})

  for (const id of ["neg-sub", "neg-member", "neg-only", "english-no", "upgrade-client", "discount"]) {
    assert.equal(view.container.querySelector(`[data-model="${id}"]`)?.getAttribute("data-member"), null, id)
  }
  const agnesRow = view.container.querySelector('[data-model="agnescode"]')!
  assert.equal(agnesRow.getAttribute("data-member"), "true")
  const agnesBadge = Array.from(agnesRow.querySelectorAll("span")).find((el) => el.textContent === "会员专享")
  assert.equal(
    agnesBadge?.getAttribute("title"),
    "需要 Pro / Ultra 订阅；免费档请求会被上游 403（subscription_required）",
  )
  const nameOnlyRow = view.container.querySelector('[data-model="name-only"]')!
  assert.equal(nameOnlyRow.getAttribute("data-member"), "true")
  const nameOnlyBadge = Array.from(nameOnlyRow.querySelectorAll("span")).find((el) => el.textContent === "会员专享")
  assert.equal(nameOnlyBadge?.getAttribute("title"), "该模型需要开通会员 / 订阅后才能使用")
  assert.match(view.getByRole("button", { name: /会员专享/ }).textContent || "", /2/)

  fireEvent.change(view.getByPlaceholderText("筛选模型…"), { target: { value: "subscription_required" } })
  await act(async () => {})
  assert.ok(view.container.querySelector('[data-model="agnescode"]'))
  assert.equal(view.container.querySelector('[data-model="name-only"]'), null)
})

test("无会员模型的通道也固定显示「会员专享」筛选入口", async () => {
  const view = render(<ModelsPanel />)
  await act(async () => {})

  const memberTab = view.getByRole("button", { name: /会员专享/ })
  assert.match(memberTab.textContent || "", /0/)
  fireEvent.click(memberTab)
  await act(async () => {})

  assert.equal(memberTab.getAttribute("aria-pressed"), "true")
  assert.ok(view.getByText("该通道暂无会员专享模型"))
})

test("会员页签选中后数据刷新为 0 条时保持筛选并显示空状态", async () => {
  const memberData = {
    models: [{ id: "member-model", name: "Member · 需订阅", state: "ok", disabled: false }],
    counts: { total: 1, usable: 1, partial: 0, limited: 0, off: 0, dead: 0 },
  }
  const plainData = {
    models: [{ id: "plain-model", name: "plain", state: "ok", disabled: false }],
    counts: { total: 1, usable: 1, partial: 0, limited: 0, off: 0, dead: 0 },
  }
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => memberData })
    .mockResolvedValueOnce({ ok: true, json: async () => plainData })
  vi.stubGlobal("fetch", fetchMock)

  const view = render(<ModelsPanel />)
  await act(async () => {})
  fireEvent.click(view.getByRole("button", { name: /会员专享/ }))
  await act(async () => {})
  assert.ok(view.container.querySelector('[data-model="member-model"]'))

  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000)
  })

  const memberTab = view.getByRole("button", { name: /会员专享/ })
  assert.equal(memberTab.getAttribute("aria-pressed"), "true")
  assert.ok(view.getByText("该通道暂无会员专享模型"))
  assert.equal(view.container.querySelector('[data-model="plain-model"]'), null)
  assert.equal(view.container.querySelector('[data-model="member-model"]'), null)
})
