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

function response(id: string, refreshMode?: string) {
  return {
    ok: true,
    json: async () => ({
      ...(refreshMode ? { refreshMode } : {}),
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
    { id: "plain", name: "plain", state: "ok", disabled: false, enabledAccounts: 1, usableAccounts: 1 },
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ models, counts: { total: 4, usable: 4, partial: 0, limited: 0, off: 0, dead: 0 } }),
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
  assert.equal(view.container.querySelector('[data-model="plain"]')?.getAttribute("data-member"), null)

  fireEvent.click(view.getByRole("button", { name: /会员专享/ }))
  await act(async () => {})
  assert.ok(view.container.querySelector('[data-model="qwen4-max"]'))
  assert.ok(view.container.querySelector('[data-model="desc-only"]'))
  assert.ok(view.container.querySelector('[data-model="upgrade-hint"]'))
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

test("会员页签选中后数据刷新为 0 条时自动回落到全部", async () => {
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

  assert.equal(view.queryByRole("button", { name: /会员专享/ }), null)
  assert.ok(view.container.querySelector('[data-model="plain-model"]'))
  assert.equal(view.container.querySelector('[data-model="member-model"]'), null)
})

test("聚合渠道不显示无账号，改为展示参与轮换的渠道数或跨渠道兜底", async () => {
  document.body.innerHTML = `
    <div class="dim-jh-providerRow" data-provider="aggregate">
      <button class="dim-jh-provider" aria-selected="true">
        <span class="dim-jh-providerLabel"><strong>聚合 (跨渠道)</strong></span>
      </button>
    </div>
  `
  const models = [
    {
      id: "auto",
      name: "Auto（聚合 · 跨渠道）",
      state: "ok",
      disabled: false,
      enabledAccounts: 0,
      usableAccounts: 0,
      activeChannels: 4,
      totalChannels: 6,
    },
    {
      id: "minimax-m4",
      name: "minimax-m4",
      state: "ok",
      disabled: false,
      enabledAccounts: 0,
      usableAccounts: 0,
      activeChannels: 3,
      totalChannels: 6,
    },
    {
      id: "fallback-only",
      name: "fallback-only",
      state: "ok",
      disabled: false,
      enabledAccounts: 0,
      usableAccounts: 0,
    },
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        provider: "aggregate",
        isAggregate: true,
        models,
        counts: { total: 3, usable: 3, partial: 0, limited: 0, off: 0, dead: 0 },
      }),
    })),
  )

  const view = render(<ModelsPanel />)
  await act(async () => {})

  assert.ok(view.getByRole("heading", { name: "聚合 (跨渠道) 模型开关" }))
  assert.equal(view.queryByText("无账号"), null)
  assert.ok(view.container.querySelector('[data-model="auto"]')?.textContent?.includes("4/6 渠道参与"))
  assert.ok(view.container.querySelector('[data-model="minimax-m4"]')?.textContent?.includes("3/6 渠道参与"))
  assert.ok(view.container.querySelector('[data-model="fallback-only"]')?.textContent?.includes("跨渠道"))
})

test("普通渠道在没有启用账号时仍正常显示无账号", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        provider: "codearts",
        isAggregate: false,
        models: [{ id: "m1", name: "m1", state: "ok", disabled: false, enabledAccounts: 0, usableAccounts: 0 }],
        counts: { total: 1, usable: 1, partial: 0, limited: 0, off: 0, dead: 0 },
      }),
    })),
  )

  const view = render(<ModelsPanel />)
  await act(async () => {})

  assert.ok(view.getByRole("heading", { name: "CodeArts 可用模型" }))
  assert.ok(view.getByText("无账号"))
})

test("聚合模型无参与渠道时标为「无参与渠道」并支持筛选及刷新回落", async () => {
  document.body.innerHTML = `
    <div class="dim-jh-providerRow" data-provider="aggregate">
      <button class="dim-jh-provider" aria-selected="true">
        <span class="dim-jh-providerLabel"><strong>聚合 (跨渠道)</strong></span>
      </button>
    </div>
  `
  const firstData = {
    provider: "aggregate",
    isAggregate: true,
    models: [
      {
        id: "m-ok",
        name: "m-ok",
        state: "ok",
        disabled: false,
        activeChannels: 1,
        totalChannels: 2,
      },
      {
        id: "m-none",
        name: "m-none",
        state: "unavailable",
        disabled: false,
        activeChannels: 0,
        totalChannels: 2,
      },
    ],
    counts: { total: 2, usable: 1, partial: 0, limited: 0, unavailable: 1, off: 0, dead: 0 },
  }
  const nextData = {
    provider: "aggregate",
    isAggregate: true,
    models: [
      {
        id: "m-ok",
        name: "m-ok",
        state: "ok",
        disabled: false,
        activeChannels: 2,
        totalChannels: 2,
      },
    ],
    counts: { total: 1, usable: 1, partial: 0, limited: 0, unavailable: 0, off: 0, dead: 0 },
  }
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: async () => firstData })
    .mockResolvedValueOnce({ ok: true, json: async () => nextData })
  vi.stubGlobal("fetch", fetchMock)

  const view = render(<ModelsPanel />)
  await act(async () => {})

  const noneRow = view.container.querySelector('[data-model="m-none"]')!
  assert.equal(noneRow.getAttribute("data-state"), "unavailable")
  assert.ok(noneRow.textContent?.includes("无参与渠道"))
  assert.ok(noneRow.textContent?.includes("0/2 渠道参与"))
  assert.equal(noneRow.textContent?.includes("可用"), false)
  assert.equal(view.queryByText("无账号"), null)

  fireEvent.click(view.getByRole("button", { name: /^可用 / }))
  await act(async () => {})
  assert.ok(view.container.querySelector('[data-model="m-ok"]'))
  assert.equal(view.container.querySelector('[data-model="m-none"]'), null)

  fireEvent.click(view.getByRole("button", { name: /^无参与渠道 / }))
  await act(async () => {})
  assert.ok(view.container.querySelector('[data-model="m-none"]'))
  assert.equal(view.container.querySelector('[data-model="m-ok"]'), null)

  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000)
  })
  assert.equal(view.queryByRole("button", { name: /^无参与渠道 / }), null)
  assert.ok(view.container.querySelector('[data-model="m-ok"]'))
})

test("模型列表显示倍率、额度重置和会员限制，受限项不计入可用", async () => {
  vi.setSystemTime(new Date(2030, 5, 6, 9, 0))
  const models = [
    {
      id: "pro",
      name: "Pro · x5",
      state: "restricted",
      restriction: "quota",
      nextResetAt: new Date(2030, 5, 7, 12, 34).getTime(),
      usableAccounts: 0,
      enabledAccounts: 1,
    },
    { id: "vip", name: "VIP · x4", state: "restricted", restriction: "membership", description: "Pro" },
    { id: "flash", name: "Flash · x0.5", state: "ok" },
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        models,
        counts: { total: 3, usable: 1, restricted: 2, partial: 0, limited: 0, off: 0, dead: 0 },
      }),
    })),
  )
  const view = render(<ModelsPanel />)
  await act(async () => {})
  const row = view.container.querySelector('[data-model="pro"]')!
  assert.match(row.textContent || "", /Pro · x5.*额度耗尽.*重置 6\/7 12:34.*0\/1 号可用/)
  assert.equal(view.container.querySelector('[data-model="vip"] [title="Pro"]')?.textContent, "会员专享")
  fireEvent.click(view.getByRole("button", { name: /受限/ }))
  assert.equal(view.container.querySelectorAll("[data-model]").length, 2)
  fireEvent.click(view.getByRole("button", { name: /^可用/ }))
  assert.equal(view.container.querySelectorAll("[data-model]").length, 1)
  assert.ok(view.getByText("Flash · x0.5"))
})

test("同日重置只显示时分，目录读取失败不误报会员限制，部分受限仍可用", async () => {
  vi.setSystemTime(new Date(2030, 5, 6, 9, 0))
  const models = [
    {
      id: "today",
      name: "Today",
      state: "restricted",
      restriction: "quota",
      nextResetAt: new Date(2030, 5, 6, 12, 34).getTime(),
    },
    {
      id: "unknown",
      state: "restricted",
      restriction: "catalog-failed",
      description: "会员专享",
      usableAccounts: 0,
      enabledAccounts: 2,
    },
    { id: "some", state: "partial", restriction: "catalog-failed", usableAccounts: 1, enabledAccounts: 2 },
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        models,
        counts: {
          total: 3,
          usable: 1,
          restricted: 2,
          partial: 1,
          partialLimited: 0,
          partialRestricted: 1,
          limited: 0,
          off: 0,
          dead: 0,
        },
      }),
    })),
  )
  const view = render(<ModelsPanel />)
  await act(async () => {})
  assert.ok(view.getByText("重置 12:34"))
  assert.ok(view.getByText("目录读取失败"))
  assert.ok(view.getByText("部分目录读取失败"))
  assert.ok(view.getByText("1/2 号确认可用"))
  assert.equal(view.queryByText("会员专享"), null)
  assert.ok(view.getByRole("button", { name: /^限流 0/ }))
  fireEvent.click(view.getByRole("button", { name: /^受限 3/ }))
  assert.equal(view.container.querySelectorAll("[data-model]").length, 3)
  fireEvent.click(view.getByRole("button", { name: /^可用 1/ }))
  assert.ok(view.container.querySelector('[data-model="some"]'))
  assert.equal(view.container.querySelectorAll("[data-model]").length, 1)
})

test("↻ 单独请求强制刷新，轮询不能取消它，完成后恢复普通 GET", async () => {
  let done!: (value: Response) => void
  const pending = new Promise<Response>((resolve) => {
    done = resolve
  })
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? pending : response("before"),
  )
  vi.stubGlobal("fetch", fetcher)
  const view = render(<ModelsPanel />)
  await act(async () => {})
  const button = view.getByTitle("刷新") as HTMLButtonElement
  fireEvent.click(button)
  fireEvent.click(button)
  expectPending()
  function expectPending() {
    assert.equal(button.disabled, true)
    assert.equal(fetcher.mock.calls.length, 2)
    assert.equal(fetcher.mock.calls[1][0], "/admin/models/api/codearts/refresh")
    assert.equal(fetcher.mock.calls[1][1]?.signal?.aborted, false)
  }
  await act(async () => {
    vi.advanceTimersByTime(30000)
  })
  expectPending()
  await act(async () => {
    done(response("after"))
  })
  assert.ok(view.getByText(/当前渠道或网关版本/))
  assert.ok(view.container.querySelector('[data-model="after"]'))
  assert.equal(button.disabled, false)
  await act(async () => {
    vi.advanceTimersByTime(30000)
  })
  assert.equal(fetcher.mock.calls[2][0], "/admin/models/api/codearts")
  assert.equal(fetcher.mock.calls[2][1]?.method, undefined)
})

test("手动刷新失败保留模型和开关，允许重试", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(response("existing"))
    .mockRejectedValueOnce(new Error("网络故障"))
    .mockResolvedValueOnce(response("new"))
  vi.stubGlobal("fetch", fetcher)
  const view = render(<ModelsPanel />)
  await act(async () => {})
  const button = view.getByTitle("刷新")
  await act(async () => {
    fireEvent.click(button)
  })
  assert.match(view.getByRole("alert").textContent ?? "", /网络故障/)
  assert.ok(view.container.querySelector('[data-model="existing"]'))
  await act(async () => {
    fireEvent.click(button)
  })
  assert.equal(view.queryByRole("alert"), null)
  assert.ok(view.container.querySelector('[data-model="new"]'))
})

test("手动刷新区分降级结果与可信刷新，catalog/aggregate 不显示提示", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(response("before"))
    .mockResolvedValueOnce(response("old", "degraded"))
    .mockResolvedValueOnce(response("catalog", "catalog"))
    .mockResolvedValueOnce(response("aggregate", "aggregate"))
  vi.stubGlobal("fetch", fetcher)
  const view = render(<ModelsPanel />)
  await act(async () => {})
  const button = view.getByTitle("刷新")

  await act(async () => {
    fireEvent.click(button)
  })
  assert.match(view.getByRole("status").textContent ?? "", /已保留上次结果/)
  assert.ok(view.container.querySelector('[data-model="old"]'))

  await act(async () => {
    fireEvent.click(button)
  })
  assert.equal(view.queryByRole("status"), null)
  assert.ok(view.container.querySelector('[data-model="catalog"]'))

  await act(async () => {
    fireEvent.click(button)
  })
  assert.equal(view.queryByRole("status"), null)
  assert.ok(view.container.querySelector('[data-model="aggregate"]'))
})
