/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, test, vi } from "vite-plus/test"

import { DaysDropdown } from "../web/pages/callers/DaysDropdown.tsx"

afterEach(cleanup)

function setup(overrides: Partial<Parameters<typeof DaysDropdown>[0]> = {}) {
  const props = {
    days: [],
    daysOpen: true,
    setOpen: vi.fn(),
    availableDays: ["2026-11-16"],
    toggleDay: vi.fn(),
    applyPreset: vi.fn(),
    ...overrides,
  }
  render(<DaysDropdown {...props} />)
  return props
}

test("日期触发器有标签，日期选项是原生键盘可操作按钮", () => {
  const props = setup()
  const trigger = screen.getByLabelText("日期（可多选，最多 31 天）")
  assert.equal(trigger.getAttribute("aria-expanded"), "true")

  const option = screen.getByRole("button", { name: /2026-11-16/ })
  assert.equal(option.getAttribute("aria-pressed"), "false")
  fireEvent.click(option)
  assert.equal(props.toggleDay.mock.calls[0][0], "2026-11-16")
})

test("点击面板外部（document mousedown）→ 收起", () => {
  const props = setup()
  fireEvent.mouseDown(document.body)
  assert.equal(props.setOpen.mock.calls.length, 1)
  assert.equal(props.setOpen.mock.calls[0][0], false)
})

test("点击面板内部 → 不收起", () => {
  const props = setup()
  fireEvent.mouseDown(screen.getByText("最近一天"))
  assert.equal(props.setOpen.mock.calls.length, 0)
})

test("点切换按钮 → setOpen(false)（当前 daysOpen=true）", () => {
  const props = setup()
  fireEvent.click(screen.getByLabelText("日期（可多选，最多 31 天）"))
  assert.equal(props.setOpen.mock.calls.length, 1)
  assert.equal(props.setOpen.mock.calls[0][0], false)
})

test("没有可用日期时，preset 按钮禁用且不会被误触发成全选", () => {
  const props = setup({ availableDays: [], days: [] })
  const all = screen.getByRole("button", { name: "全部" })
  assert.equal(all.hasAttribute("disabled"), true)
  fireEvent.click(all)
  assert.equal(props.applyPreset.mock.calls.length, 0)
  assert.equal(all.className.includes("on"), false)
})
