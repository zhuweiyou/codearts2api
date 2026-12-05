/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vitest"

import { AccountNotesPanel } from "../web/components/AccountNotesPanel.tsx"

const REF = "RACCOON_ACCOUNT_ABCD1234"

function mountUpstreamCard() {
  const card = document.createElement("div")
  card.className = "dim-jh-accountCard"
  const code = document.createElement("code")
  code.textContent = REF
  card.appendChild(code)
  document.body.appendChild(card)
  return card
}

function chipText(card: HTMLElement) {
  const chip = card.querySelector('[data-c2a-chip="1"]') as HTMLElement | null
  return chip && chip.style.display !== "none" ? chip.textContent : null
}

let notesStore: Record<string, string>

beforeEach(() => {
  notesStore = { [REF]: "老备注" }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: any) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body))
        if (body.note) notesStore[body.ref] = body.note
        else delete notesStore[body.ref]
        return Response.json({ ok: true, notes: notesStore })
      }
      return Response.json({ notes: notesStore })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
})

test("卡片先渲染、备注接口后返回时，仍能把已有备注回填到 chip（回填竞态）", async () => {
  const card = mountUpstreamCard()
  render(<AccountNotesPanel />)
  // 注入后先出现「+ 备注」（此时 fetch 尚未返回或刚返回）
  await waitFor(() => assert.ok(card.querySelector('[data-c2a-note="1"]')))
  // 备注数据到达后，chip 应显示旧备注
  await waitFor(() => assert.equal(chipText(card), "老备注"))
})

test("保存备注后 chip 更新、「+ 备注」隐藏", async () => {
  const card = mountUpstreamCard()
  render(<AccountNotesPanel />)
  await waitFor(() => assert.equal(chipText(card), "老备注"))

  const input = card.querySelector('[data-c2a-note="1"] input') as HTMLInputElement
  const addBtn = card.querySelector('[data-c2a-add="1"]') as HTMLElement
  // 触发编辑：点「✎」
  act(() => {
    ;(card.querySelector('[data-c2a-edit="1"]') as HTMLElement).click()
  })
  assert.equal(input.style.display, "inline-block")

  act(() => {
    input.value = "新备注"
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  })

  await waitFor(() => assert.equal(chipText(card), "新备注"))
  assert.equal(addBtn.style.display, "none")
})
