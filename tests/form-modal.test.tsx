/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, test, vi } from "vite-plus/test"

import { FormModal } from "../web/pages/callers/FormModal.tsx"

afterEach(() => {
  cleanup()
  delete (window as any).__c2aFormBackdropClose
})

const fields = [{ key: "name", label: "名称" }]

function renderModal() {
  const onClose = vi.fn()
  const { container } = render(<FormModal title="新建分组" fields={fields} onOk={async () => {}} onClose={onClose} />)
  const overlay = container.firstChild as HTMLElement
  return { onClose, overlay }
}

test("调用方弹窗不依赖渠道页上游样式", () => {
  const { container } = render(<FormModal title="编辑" fields={fields} onOk={async () => {}} onClose={() => {}} />)
  const classes = Array.from(container.querySelectorAll("[class]")).flatMap((el) => Array.from(el.classList))
  assert.equal(
    classes.some((name) => name.startsWith("dim-jh-")),
    false,
  )
})

test("字段标签与输入控件关联", () => {
  render(
    <FormModal
      title="编辑"
      fields={[
        { key: "name", label: "名称" },
        { key: "note", label: "备注", type: "textarea" },
        { key: "group", label: "分组", type: "select", options: [{ value: "a", label: "A" }] },
      ]}
      onOk={async () => {}}
      onClose={() => {}}
    />,
  )

  assert.equal(screen.getByLabelText("名称").getAttribute("type"), "text")
  assert.equal(screen.getByLabelText("备注").tagName, "TEXTAREA")
  assert.equal(screen.getByLabelText("分组").tagName, "SELECT")
})

test("Esc 关闭", () => {
  const { onClose } = renderModal()
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  assert.equal(onClose.mock.calls.length, 1)
})

test("默认点遮罩不关", () => {
  const { onClose, overlay } = renderModal()
  fireEvent.mouseDown(overlay)
  fireEvent.click(overlay)
  assert.equal(onClose.mock.calls.length, 0)
})

test("__c2aFormBackdropClose=true 时点遮罩关闭", () => {
  ;(window as any).__c2aFormBackdropClose = true
  const { onClose, overlay } = renderModal()
  fireEvent.mouseDown(overlay)
  fireEvent.click(overlay)
  assert.equal(onClose.mock.calls.length, 1)
})

test("首字段自动聚焦", () => {
  renderModal()
  const input = screen.getByRole("textbox")
  assert.equal(document.activeElement, input)
})
