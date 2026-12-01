/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router-dom"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

import type { NetworkSettings } from "../web/api/network-settings"
import { rpcCall } from "../web/api/rpc"
import { ensureUpstreamPage } from "../web/api/upstream"
import App from "../web/App"
import ChannelsPage from "../web/pages/channels"
import { NetworkProxyNotice } from "../web/pages/overview/NetworkProxyNotice"

vi.mock("../web/api/rpc", () => ({ rpcCall: vi.fn(), hostRpcCall: vi.fn() }))
vi.mock("../web/api/upstream", () => ({
  ensureUpstreamPage: vi.fn(),
  registerUpstreamListener: vi.fn(() => () => {}),
}))
vi.mock("../web/hooks/useAdminAuthVisible", () => ({ useAdminAuthVisible: () => false }))
vi.mock("../web/pages/channels/MobileProviderPicker", () => ({ MobileProviderPicker: () => null }))
vi.mock("../web/pages/channels/ModelsPanelHost", () => ({ ModelsPanelHost: () => null }))
vi.mock("../web/pages/overview/index", () => ({
  default: () => <div data-testid="overview-page">overview</div>,
}))
vi.mock("../web/pages/callers/index", () => ({
  default: () => <div data-testid="callers-page">callers</div>,
}))

const rpc = vi.mocked(rpcCall)
const loadUpstream = vi.mocked(ensureUpstreamPage)

const initial: NetworkSettings = {
  global: { mode: "proxy", panelMode: "proxy", label: "https://proxy.example:8443", origin: "panel" },
  channels: [
    {
      id: "gemini",
      name: "Gemini Code Assist",
      setting: { mode: "inherit", panelMode: "inherit", origin: "builtin", label: "" },
      inheritsGlobal: true,
    },
    {
      id: "qoder",
      name: "Qoder",
      setting: { mode: "direct", panelMode: "direct", origin: "panel", label: "" },
      inheritsGlobal: false,
    },
  ],
  noProxy: ["*.example.org"],
  builtinNoProxy: ["127.0.0.1", "localhost", "::1"],
  inheritedNoProxy: ["10.0.0.0/8"],
}

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{location.pathname + location.search}</div>
}

beforeEach(() => {
  rpc.mockReset()
  rpc.mockResolvedValue(initial)
  loadUpstream.mockReset()
  loadUpstream.mockResolvedValue(() => <div data-testid="upstream-page">channels</div>)
})

afterEach(cleanup)

test("总览按实时状态展示影响数量与渠道设置弹窗链接，直连后提示消失", async () => {
  await act(async () => {
    render(
      <MemoryRouter>
        <NetworkProxyNotice active />
      </MemoryRouter>,
    )
  })
  assert.ok(screen.getByText("全局代理已启用，影响 1 个渠道"))
  assert.equal(screen.getByRole("link", { name: "前往设置" }).getAttribute("href"), "/channels?openSettings=network")
  const direct: NetworkSettings = { ...initial, global: { ...initial.global, mode: "direct" } }
  rpc.mockResolvedValueOnce(direct)
  await act(async () => {
    window.dispatchEvent(new Event("dim-jh:network-settings-changed"))
  })
  assert.equal(screen.queryByLabelText("全局代理状态"), null)
})

test("页头保留总览/渠道管理/调用方/版本与更新导航链接，不渲染设置选项卡", async () => {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/overview"]}>
        <App />
      </MemoryRouter>,
    )
  })
  const nav = screen.getByRole("navigation", { name: "主导航" })
  const links = within(nav)
    .getAllByRole("link")
    .map((el) => el.textContent?.trim())
  assert.deepEqual(links, ["总览", "渠道管理", "调用方", "版本与更新"])
  assert.equal(within(nav).queryByRole("link", { name: "设置" }), null)
})

test("访问 /channels?openSettings=network 或旧 /settings 路由时打开渠道设置网络分区", async () => {
  const events: Array<string | undefined> = []
  const onOpen = (event: Event) => {
    events.push((event as CustomEvent<{ section?: string }>).detail?.section)
  }
  window.addEventListener("dim-jh:open-settings", onOpen)
  try {
    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/settings"]}>
          <App />
          <LocationProbe />
        </MemoryRouter>,
      )
    })
    assert.ok(await screen.findByTestId("upstream-page"))
    assert.deepEqual(events, ["network"])
    assert.equal(screen.getByTestId("location").textContent, "/channels")

    events.length = 0
    cleanup()

    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/channels?openSettings=network"]}>
          <ChannelsPage />
          <LocationProbe />
        </MemoryRouter>,
      )
    })
    assert.ok(await screen.findByTestId("upstream-page"))
    assert.deepEqual(events, ["network"])
    assert.equal(screen.getByTestId("location").textContent, "/channels")
  } finally {
    window.removeEventListener("dim-jh:open-settings", onOpen)
  }
})
