/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { StrictMode, useState } from "react"

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, test, vi } from "vite-plus/test"

import { DoubaoCookieGuide } from "../web/pages/channels/DoubaoCookieGuide"

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

function UpstreamModal({ open = true }: { open?: boolean }) {
  const [cookieText, setCookieText] = useState("")
  if (!open) return null
  return (
    <div className="dim-jh-modalOverlay">
      <div className="dim-jh-modal" role="dialog" aria-modal="true" aria-label="粘贴 Cookie 登录豆包">
        <div className="dim-jh-modalHead">
          <div className="dim-jh-modalTitle">粘贴 Cookie 登录豆包</div>
        </div>
        <div className="dim-jh-modalBody">
          <p className="dim-jh-modalHint">按 F12 打开开发者工具，从网络请求中复制 Cookie。</p>
          <p className="dim-jh-modalHint">HttpOnly 无法通过 document.cookie 读取。</p>
          <ol className="dim-jh-modalHint">
            <li>复制 Cookie 请求头</li>
          </ol>
          <textarea
            value={cookieText}
            onChange={(event) => setCookieText(event.target.value)}
            placeholder="sessionid=…"
          />
          <div className="dim-jh-error">导入失败：Cookie 已失效</div>
        </div>
        <div className="dim-jh-modalActions">
          <button type="button" className="dim-jh-btnPrimary" disabled={!cookieText.trim()}>
            导入账号
          </button>
          <button type="button">取消</button>
        </div>
      </div>
    </div>
  )
}

function mountUpstreamModal() {
  const view = render(<UpstreamModal />)
  const textarea = document.querySelector("textarea") as HTMLTextAreaElement
  const importButton = document.querySelector(".dim-jh-modalActions button") as HTMLButtonElement
  return { ...view, textarea, importButton }
}

function mockClipboard(readText: () => Promise<string>) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } })
}

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  document.body.replaceChildren()
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor)
  else delete (navigator as any).clipboard
})

test("豆包弹窗显示三步新手引导并隐藏上游技术说明", async () => {
  const readText = vi.fn(async () => "sessionid=test")
  mockClipboard(readText)
  mountUpstreamModal()
  render(
    <StrictMode>
      <DoubaoCookieGuide />
    </StrictMode>,
  )

  const steps = await screen.findByRole("list", { name: "豆包 Cookie 导入步骤" })
  assert.equal(steps.querySelectorAll("li").length, 3)
  assert.ok(steps.textContent?.includes("Copy as cURL"))
  assert.equal(screen.getByRole("link", { name: "打开豆包官网" }).getAttribute("href"), "https://www.doubao.com/")
  const hints = Array.from(
    document.querySelectorAll(".dim-jh-modalBody > p.dim-jh-modalHint, .dim-jh-modalBody > ol.dim-jh-modalHint"),
  )
  assert.equal(hints.length, 3)
  for (const hint of hints) assert.equal((hint as HTMLElement).style.display, "none")
  assert.equal((document.querySelector(".dim-jh-error") as HTMLElement).style.display, "")
  assert.equal(screen.getAllByRole("list", { name: "豆包 Cookie 导入步骤" }).length, 1)
  assert.equal(readText.mock.calls.length, 0)
})

test("点击剪贴板按钮后填入 React 受控输入框并启用上游导入按钮", async () => {
  const pasted = 'curl https://www.doubao.com/ -H "Cookie: sessionid=test"'
  mockClipboard(async () => pasted)
  const { textarea, importButton } = mountUpstreamModal()
  render(<DoubaoCookieGuide />)

  fireEvent.click(await screen.findByRole("button", { name: "从剪贴板粘贴" }))

  await waitFor(() => assert.equal(textarea.value, pasted))
  assert.equal(importButton.disabled, false)
  assert.match(screen.getByRole("status").textContent || "", /内容已就绪/)
})

test("剪贴板不可用时提示手动 Ctrl+V，不静默失败", async () => {
  mockClipboard(async () => {
    throw new Error("clipboard unavailable")
  })
  mountUpstreamModal()
  render(<DoubaoCookieGuide />)

  fireEvent.click(await screen.findByRole("button", { name: "从剪贴板粘贴" }))

  assert.match((await screen.findByRole("alert")).textContent || "", /Ctrl\+V/)
})

test("HTTP 环境缺少 navigator.clipboard 时提示环境不支持并引导手动粘贴", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
  mountUpstreamModal()
  render(<DoubaoCookieGuide />)

  fireEvent.click(await screen.findByRole("button", { name: "从剪贴板粘贴" }))

  const alert = await screen.findByRole("alert")
  assert.match(alert.textContent || "", /不支持自动读取剪贴板/)
  assert.match(alert.textContent || "", /Ctrl\+V/)
})

test("读取剪贴板期间按钮显示忙碌并禁用", async () => {
  let resolveClipboard!: (value: string) => void
  const pending = new Promise<string>((resolve) => {
    resolveClipboard = resolve
  })
  mockClipboard(() => pending)
  mountUpstreamModal()
  render(<DoubaoCookieGuide />)

  const button = (await screen.findByRole("button", { name: "从剪贴板粘贴" })) as HTMLButtonElement
  fireEvent.click(button)

  await waitFor(() => assert.equal(button.textContent, "正在读取…"))
  assert.equal(button.disabled, true)

  resolveClipboard("sessionid=test")
  await waitFor(() => assert.equal(button.disabled, false))
  assert.equal(button.textContent, "从剪贴板粘贴")
})

test("空剪贴板保留导入禁用并提示重新复制", async () => {
  mockClipboard(async () => "   ")
  const { importButton } = mountUpstreamModal()
  render(<DoubaoCookieGuide />)

  fireEvent.click(await screen.findByRole("button", { name: "从剪贴板粘贴" }))

  assert.match((await screen.findByRole("alert")).textContent || "", /重新.*复制/)
  assert.equal(importButton.disabled, true)
})

test("弹窗关闭后移除引导并恢复上游说明与 placeholder", async () => {
  mockClipboard(async () => "sessionid=test")
  const view = mountUpstreamModal()
  const hint = document.querySelector(".dim-jh-modalBody > p") as HTMLElement
  const textarea = document.querySelector("textarea") as HTMLTextAreaElement
  const originalPlaceholder = textarea.placeholder
  render(<DoubaoCookieGuide />)
  await screen.findByRole("list", { name: "豆包 Cookie 导入步骤" })
  assert.equal(hint.style.display, "none")
  assert.equal(textarea.placeholder, "把刚刚复制的内容粘贴到这里")

  view.unmount()

  await waitFor(() => assert.equal(screen.queryByRole("list", { name: "豆包 Cookie 导入步骤" }), null))
  assert.equal(hint.style.display, "")
  assert.equal(textarea.placeholder, originalPlaceholder)
})

test("旧弹窗的剪贴板请求不会写入新弹窗", async () => {
  let resolveClipboard!: (value: string) => void
  const pending = new Promise<string>((resolve) => {
    resolveClipboard = resolve
  })
  mockClipboard(() => pending)
  const first = mountUpstreamModal()
  const staleDispatch = vi.spyOn(first.textarea, "dispatchEvent").mockReturnValue(true)
  render(<DoubaoCookieGuide />)
  fireEvent.click(await screen.findByRole("button", { name: "从剪贴板粘贴" }))

  first.rerender(<UpstreamModal open={false} />)
  await act(async () => {})
  first.rerender(<UpstreamModal open />)
  const secondTextarea = document.querySelector("textarea") as HTMLTextAreaElement
  const secondImportButton = document.querySelector(".dim-jh-modalActions button") as HTMLButtonElement
  await act(async () => {})
  assert.equal(document.querySelectorAll('ol[aria-label="豆包 Cookie 导入步骤"]').length, 1)

  resolveClipboard("sessionid=late")
  await pending
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(secondTextarea.value, "")
  assert.equal(secondImportButton.disabled, true)
  assert.equal(staleDispatch.mock.calls.length, 0)
  assert.equal(document.querySelector('[role="status"], [role="alert"]'), null)
})
