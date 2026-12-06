/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, test, vi } from "vite-plus/test"

import { ModelsPanelHost } from "../web/pages/channels/ModelsPanelHost"

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function setup(provider: string, sectionClass: string) {
  document.body.innerHTML = `
    <div class="dim-jh-providerRow" data-provider="${provider}">
      <button class="dim-jh-provider" aria-selected="true">
        <span class="dim-jh-providerLabel"><strong>${provider}</strong></span>
      </button>
    </div>
    <main class="dim-jh-panel"><section class="${sectionClass}">渠道设置</section></main>
  `
  const models = ["kimi", "other"].map((id) => ({ id, name: id, state: "ok", enabledAccounts: 1, usableAccounts: 1 }))
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ models, counts: { total: 2, usable: 2, partial: 0, limited: 0, off: 0, dead: 0 } }),
    })),
  )
  render(<ModelsPanelHost />)
  return document.querySelector<HTMLElement>("main > section")!
}

test("Tab 与面板语义匹配，并支持方向键切换", async () => {
  setup("codearts", "dim-jh-accountSection")
  const account = await screen.findByRole("tab", { name: "账号管理" })
  const models = screen.getByRole("tab", { name: "可用模型" })

  for (const tab of [account, models]) {
    const panelId = tab.getAttribute("aria-controls")
    assert.ok(panelId)
    assert.equal(document.getElementById(panelId!)?.getAttribute("role"), "tabpanel")
  }

  fireEvent.keyDown(account, { key: "ArrowRight" })
  assert.equal(models.getAttribute("aria-selected"), "true")
  assert.equal(document.activeElement, models)
})

for (const [provider, sectionClass, firstTab, secondTab] of [
  ["codearts", "dim-jh-accountSection", "账号管理", "可用模型"],
  ["aggregate", "dim-jh-aggPanel", "轮换配置", "模型开关"],
] as const) {
  test(`${provider}：Tab 文案正确，且模型搜索期间隐藏渠道设置、返回时恢复`, async () => {
    const section = setup(provider, sectionClass)
    assert.ok(await screen.findByRole("tab", { name: firstTab }))
    fireEvent.click(screen.getByRole("tab", { name: secondTab }))
    await waitFor(() => assert.equal(section.style.display, "none"))
    await screen.findByRole("switch", { name: "kimi 是否启用" })

    const input = screen.getByPlaceholderText("筛选模型…")
    fireEvent.change(input, { target: { value: "kimi" } })
    await waitFor(() => assert.equal(screen.queryByRole("switch", { name: "other 是否启用" }), null))
    assert.equal(section.style.display, "none")
    fireEvent.change(input, { target: { value: "no-match" } })
    await screen.findByText("没有匹配的模型")
    assert.equal(section.style.display, "none")

    fireEvent.click(screen.getByRole("tab", { name: firstTab }))
    await waitFor(() => assert.equal(section.style.display, ""))
    assert.equal(document.querySelector<HTMLElement>("[data-c2a-models]")!.style.display, "none")
  })
}

test("在普通渠道与聚合渠道之间切换时更新 Tab 文案并回到默认 Tab", async () => {
  const prevSection = setup("codearts", "dim-jh-accountSection")
  fireEvent.click(await screen.findByRole("tab", { name: "可用模型" }))
  await screen.findByRole("switch", { name: "kimi 是否启用" })

  const row = document.querySelector<HTMLElement>(".dim-jh-providerRow")!
  const main = document.querySelector<HTMLElement>("main.dim-jh-panel")!
  const aggSection = document.createElement("div")
  aggSection.className = "dim-jh-aggPanel"
  aggSection.textContent = "聚合配置"
  row.setAttribute("data-provider", "aggregate")
  main.replaceChild(aggSection, prevSection)

  const rotateTab = await screen.findByRole("tab", { name: "轮换配置" })
  assert.ok(screen.getByRole("tab", { name: "模型开关" }))
  assert.equal(rotateTab.getAttribute("aria-selected"), "true")
  assert.equal(screen.queryByRole("tab", { name: "账号管理" }), null)

  const accountSection = document.createElement("section")
  accountSection.className = "dim-jh-accountSection"
  accountSection.textContent = "渠道设置"
  row.setAttribute("data-provider", "codearts")
  main.replaceChild(accountSection, aggSection)
  assert.ok(await screen.findByRole("tab", { name: "账号管理" }))
  assert.ok(screen.getByRole("tab", { name: "可用模型" }))
})

test("没有支持的渠道内容时隐藏 Tab 和模型面板", async () => {
  setup("unknown", "unknown-panel")
  await waitFor(() => assert.equal(document.querySelector<HTMLElement>("[data-c2a-tabs]")!.style.display, "none"))
  assert.equal(document.querySelector<HTMLElement>("[data-c2a-models]")!.style.display, "none")
})
