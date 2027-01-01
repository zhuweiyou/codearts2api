/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

const mocks = vi.hoisted(() => ({
  ensureUpstreamPage: vi.fn(async () => () => null),
}))

vi.mock("../web/api/upstream", () => mocks)
vi.mock("../web/hooks/useMeasureGutter", () => ({ useMeasureGutter: () => undefined }))
vi.mock("../web/hooks/useAdminAuthVisible", () => ({ useAdminAuthVisible: () => false }))
vi.mock("../web/components/OAuthRelayFix", () => ({ OAuthRelayFix: () => <button type="button">回调修复</button> }))
vi.mock("../web/components/VersionBadge", () => ({ VersionBadge: () => <button type="button">v0.0.0</button> }))
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useRoutes: () => <div data-testid="route-content">页面内容</div> }
})

import App from "../web/App"

beforeEach(() => {
  mocks.ensureUpstreamPage.mockClear()
  document.documentElement.removeAttribute("data-theme")
})

afterEach(() => {
  cleanup()
})

function renderApp(path = "/overview") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  )
}

test("主导航使用页面链接语义并标记当前页", () => {
  renderApp()
  const nav = screen.getByRole("navigation", { name: "主导航" })
  const current = within(nav).getByRole("link", { name: "总览" })
  const channels = within(nav).getByRole("link", { name: "渠道管理" })

  screen.getByRole("link", { name: "codearts2api 总览" })
  if (current.getAttribute("aria-current") !== "page") throw new Error("总览链接应标记为当前页")
  fireEvent.click(channels)
  if (channels.getAttribute("aria-current") !== "page") throw new Error("切换后渠道链接应标记为当前页")
  within(nav).getByRole("link", { name: "调用方" })

  screen.getByRole("navigation", { name: "底部导航" })
  if (screen.queryByRole("tablist", { name: "主导航" })) throw new Error("主导航不应再伪装成 Tab")
})

test("进入非渠道页不预加载上游大包", () => {
  renderApp()
  if (mocks.ensureUpstreamPage.mock.calls.length !== 0) throw new Error("总览页不应触发上游 bundle 加载")
})

test("移动端更多操作可展开，切换页面后关闭", () => {
  renderApp()
  const more = screen.getByRole("button", { name: "更多操作" })
  if (more.getAttribute("aria-expanded") !== "false") throw new Error("更多操作默认应收起")

  fireEvent.click(more)
  if (more.getAttribute("aria-expanded") !== "true") throw new Error("更多操作应展开")
  const actions = document.getElementById("c2a-actions")
  if (!actions?.classList.contains("c2a-actions--open")) throw new Error("移动端操作面板应展开")

  fireEvent.click(screen.getByRole("navigation", { name: "底部导航" }).querySelector('a[href="/callers"]')!)
  if (more.getAttribute("aria-expanded") !== "false") throw new Error("切换页面后更多操作应关闭")
})
