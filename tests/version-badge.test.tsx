/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

const { fetchVersionStatusMock } = vi.hoisted(() => ({ fetchVersionStatusMock: vi.fn() }))
vi.mock("../web/api/version", () => ({ fetchVersionStatus: fetchVersionStatusMock }))

import { VersionBadge } from "../web/components/VersionBadge.tsx"

const BASE = {
  current: {
    version: "1.2.3",
    displayVersion: "v1.2.3",
    isRelease: true,
    revision: "abcdef1234567890",
    shortRevision: "abcdef1",
    upstream: {
      packageName: "dsh-providers-hub",
      version: "0.3.0",
      commit: "1ba0f5ed42dba33a3f142786f0f1075f11529ace",
      shortCommit: "1ba0f5e",
    },
  },
  latest: null,
  hasUpdate: false,
  checkedAt: null,
  checkStatus: "idle" as const,
  checkError: null,
}

function statusOf(overrides: Record<string, any> = {}) {
  return { ...BASE, ...overrides }
}

beforeEach(() => {
  fetchVersionStatusMock.mockReset()
})

afterEach(cleanup)

test("徽标展示当前版本", async () => {
  fetchVersionStatusMock.mockResolvedValue(statusOf())
  render(<VersionBadge />)
  await waitFor(() => {
    assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("v1.2.3"))
  })
})

test("发现新版本显示圆点，无更新不显示圆点", async () => {
  fetchVersionStatusMock.mockResolvedValue(
    statusOf({
      hasUpdate: true,
      latest: { tagName: "v2.0.0", version: "2.0.0", name: "r", publishedAt: "", htmlUrl: "", notes: "" },
      checkStatus: "ok",
    }),
  )
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByTestId("c2a-version-dot")))

  cleanup()
  fetchVersionStatusMock.mockReset()
  fetchVersionStatusMock.mockResolvedValue(statusOf({ checkStatus: "ok" }))
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ })))
  assert.equal(screen.queryByTestId("c2a-version-dot"), null)
})

test("点击徽标弹出只读弹窗：显示当前版本、上游版本与短提交", async () => {
  fetchVersionStatusMock.mockResolvedValue(statusOf())
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("v1.2.3")))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  const dialog = screen.getByRole("dialog")
  assert.ok(dialog.textContent?.includes("codearts2api"))
  assert.ok(dialog.textContent?.includes("v1.2.3"))
  assert.ok(dialog.textContent?.includes("abcdef1"))
  assert.ok(dialog.textContent?.includes("dsh-providers-hub"))
  assert.ok(dialog.textContent?.includes("0.3.0"))
  assert.ok(dialog.textContent?.includes("1ba0f5e"))
})

test("更新日志按纯文本渲染，脚本标签不执行", async () => {
  fetchVersionStatusMock.mockResolvedValue(
    statusOf({
      latest: {
        tagName: "v2.0.0",
        version: "2.0.0",
        name: "r",
        publishedAt: "2024-05-05T00:00:00Z",
        htmlUrl: "https://github.com/zhuweiyou/codearts2api/releases/tag/v2.0.0",
        notes: "## 变更\n- <script>alert(1)</script>\n普通段落",
      },
    }),
  )
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("v1.2.3")))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  const dialog = screen.getByRole("dialog")
  assert.equal(dialog.querySelector("script"), null)
  assert.ok(dialog.textContent?.includes("<script>alert(1)</script>"))
  const link = screen.getByRole("link", { name: "在 GitHub 查看" }) as HTMLAnchorElement
  assert.equal(link.getAttribute("href"), "https://github.com/zhuweiyou/codearts2api/releases/tag/v2.0.0")
  assert.equal(link.getAttribute("rel"), "noopener noreferrer")
})

test("非法 html_url 不渲染外链", async () => {
  fetchVersionStatusMock.mockResolvedValue(
    statusOf({
      latest: {
        tagName: "v2.0.0",
        version: "2.0.0",
        name: "r",
        publishedAt: "",
        htmlUrl: "https://evil.example.com/x",
        notes: "",
      },
    }),
  )
  render(<VersionBadge />)
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  assert.equal(screen.queryByRole("link", { name: "在 GitHub 查看" }), null)
})

test("点击检查更新触发 check=1&fresh=1 请求", async () => {
  fetchVersionStatusMock.mockResolvedValue(statusOf())
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ })))
  fetchVersionStatusMock.mockClear()
  fetchVersionStatusMock.mockResolvedValue(statusOf({ checkStatus: "ok" }))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }))
  await waitFor(() => assert.ok(fetchVersionStatusMock.mock.calls.length >= 1))
  const call = fetchVersionStatusMock.mock.calls.at(-1)?.[0]
  assert.equal(call?.check, true)
  assert.equal(call?.fresh, true)
})

test("检查失败时友好展示错误提示", async () => {
  fetchVersionStatusMock.mockResolvedValue(statusOf({ checkStatus: "error", checkError: "网络不可达" }))
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("v1.2.3")))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  await waitFor(() => assert.ok(screen.getAllByText(/检查失败/).length >= 1))
  assert.ok(screen.getByText(/网络不可达/))
})

test("Esc 关闭弹窗", async () => {
  fetchVersionStatusMock.mockResolvedValue(statusOf())
  render(<VersionBadge />)
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  assert.ok(screen.getByRole("dialog"))
  fireEvent.keyDown(document, { key: "Escape" })
  assert.equal(screen.queryByRole("dialog"), null)
})

test("请求失败静默降级，不抛错", async () => {
  fetchVersionStatusMock.mockRejectedValue(new Error("boom"))
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ })))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  assert.ok(screen.getByRole("dialog"))
})

test("开发版弹窗中提交号只出现一次且上游版本带 v 前缀", async () => {
  fetchVersionStatusMock.mockResolvedValue(
    statusOf({
      current: {
        version: "0.0.0-dev.58c7d3e",
        displayVersion: "dev (58c7d3e)",
        isRelease: false,
        revision: "58c7d3e900000000",
        shortRevision: "58c7d3e",
        upstream: {
          packageName: "dsh-providers-hub",
          version: "0.4.0-rc.9",
          commit: "1ba0f5ed42dba33a3f142786f0f1075f11529ace",
          shortCommit: "1ba0f5e",
        },
      },
      checkedAt: "2027-01-02T01:00:00Z",
      checkStatus: "ok",
    }),
  )
  render(<VersionBadge />)
  await waitFor(() =>
    assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("dev (58c7d3e)")),
  )
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  const dialog = screen.getByRole("dialog")
  const text = dialog.textContent ?? ""
  assert.equal((text.match(/58c7d3e/g) ?? []).length, 1)
  assert.ok(text.includes("v0.4.0-rc.9"))
  assert.ok(text.includes("上次检查"))
})

test("手动检查更新请求 reject 时弹窗展示错误提示", async () => {
  fetchVersionStatusMock.mockResolvedValue(statusOf())
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("v1.2.3")))
  fetchVersionStatusMock.mockRejectedValueOnce(new Error("网关不可用（HTTP 502）"))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }))
  await waitFor(() => assert.ok(screen.getByRole("alert").textContent?.includes("网关不可用（HTTP 502）")))
})

test("后台慢请求在手动检查更新后返回不会覆盖较新结果", async () => {
  let resolveBg!: (value: any) => void
  const bgPromise = new Promise<any>((resolve) => {
    resolveBg = resolve
  })
  fetchVersionStatusMock.mockImplementation((opts?: { check?: boolean; fresh?: boolean }) => {
    if (opts?.fresh === true) {
      return Promise.resolve(
        statusOf({
          hasUpdate: true,
          checkStatus: "ok",
          latest: { tagName: "v2.0.0", version: "2.0.0", name: "new", publishedAt: "", htmlUrl: "", notes: "" },
        }),
      )
    }
    if (opts?.check === true) return bgPromise
    return Promise.resolve(statusOf())
  })
  render(<VersionBadge />)
  await waitFor(() => assert.ok(screen.getByRole("button", { name: /版本信息/ }).textContent?.includes("v1.2.3")))
  fireEvent.click(screen.getByRole("button", { name: /版本信息/ }))
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }))
  await waitFor(() => assert.ok(screen.getByRole("dialog").textContent?.includes("发现新版本 v2.0.0")))

  resolveBg(
    statusOf({
      hasUpdate: false,
      checkStatus: "ok",
      latest: { tagName: "v1.2.3", version: "1.2.3", name: "old", publishedAt: "", htmlUrl: "", notes: "" },
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(screen.getByRole("dialog").textContent?.includes("发现新版本 v2.0.0"))
  assert.ok(screen.getByTestId("c2a-version-dot"))
})
