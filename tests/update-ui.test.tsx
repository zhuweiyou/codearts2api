// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { applyUpdate, checkForUpdates, getUpdateStatus, saveUpdateProxy } from "../web/api/update.ts"
import UpdatePage from "../web/pages/update/index.tsx"
import { VersionBadge } from "../web/components/VersionBadge.tsx"

vi.mock("../web/api/update.ts", () => ({
  UPDATE_STATUS_EVENT: "codearts2api:update-status",
  getUpdateStatus: vi.fn(),
  checkForUpdates: vi.fn(),
  applyUpdate: vi.fn(),
  saveUpdateProxy: vi.fn(),
  getUpstreamStatus: vi.fn(async () => ({
    currentVersion: "0.1.16",
    proxy: "https://gh-proxy.com/",
    phase: "idle",
    updateAvailable: false,
    sourceUpdateSupported: true,
    currentUpstream: "fcc3c13",
    upstreamUpdateAvailable: false,
  })),
  checkUpstream: vi.fn(),
  applyUpstream: vi.fn(),
}))

const state = {
  currentVersion: "0.1.16",
  proxy: "https://gh-proxy.com/",
  phase: "idle",
  updateAvailable: true,
  sourceUpdateSupported: true,
  appBranch: "deploy/trae-member-production",
  currentAppCommit: "0000000000",
  message: "fork 分支有新提交 abc1234",
  latestApp: {
    sha: "abc1234000000000000000000000000000000000",
    shortSha: "abc1234",
    message: "- feat: 在线更新\n- fix: 版本号展示",
    date: "2026-11-28T00:00:00Z",
  },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getUpdateStatus).mockResolvedValue(state)
  vi.mocked(checkForUpdates).mockResolvedValue({ ...state, message: "checked" })
  vi.mocked(applyUpdate).mockResolvedValue({ ...state, phase: "applying" })
  vi.mocked(saveUpdateProxy).mockImplementation(async (proxy) => ({ ...state, proxy }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("update UI", () => {
  test("uses page landmark semantics instead of an orphan tabpanel", async () => {
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    expect(await screen.findByRole("heading", { name: "版本与更新", level: 1 })).toBeTruthy()
    expect(screen.queryByRole("tabpanel")).toBeNull()
  })

  test("shows a version link in the top bar", async () => {
    render(
      <MemoryRouter>
        <VersionBadge />
      </MemoryRouter>,
    )
    expect((await screen.findByRole("link", { name: /v0\.1\.16/ })).getAttribute("href")).toBe("/update")
  })

  test("renders release notes and saves a custom proxy", async () => {
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    expect((await screen.findByText(/- feat: 在线更新/)).textContent).toContain("- feat: 在线更新")
    const input = screen.getByLabelText("更新代理") as HTMLInputElement
    expect(input.value).toBe("https://gh-proxy.com/")
    fireEvent.change(input, { target: { value: "https://proxy.example.com" } })
    fireEvent.click(screen.getByRole("button", { name: "保存代理" }))
    await waitFor(() => expect(saveUpdateProxy).toHaveBeenCalledWith("https://proxy.example.com"))
  })

  test("checks and applies an available update after confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole("button", { name: "检查更新" }))
    await waitFor(() => expect(checkForUpdates).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole("button", { name: /更新到 abc1234/ }))
    await waitFor(() => expect(applyUpdate).toHaveBeenCalledOnce())
    expect(confirm).toHaveBeenCalledOnce()
    confirm.mockRestore()
  })

  test("polls status while an update is being applied", async () => {
    vi.mocked(getUpdateStatus)
      .mockResolvedValueOnce({ ...state, phase: "applying", message: "正在切换版本" })
      .mockResolvedValue({
        ...state,
        phase: "success",
        currentVersion: "0.1.17",
        updateAvailable: false,
        message: "已更新到 v0.1.17",
      })
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    expect((await screen.findByText("正在切换并重启")).textContent).toBe("正在切换并重启")
    await waitFor(() => expect(screen.getByText("更新成功")).toBeTruthy(), { timeout: 4000 })
    expect(screen.getAllByText("v0.1.17")).toHaveLength(2)
  })

  test("keeps polling after the apply connection drops and clears the error on success", async () => {
    vi.mocked(getUpdateStatus)
      .mockResolvedValueOnce(state)
      .mockResolvedValue({
        ...state,
        phase: "success",
        currentVersion: "0.1.17",
        updateAvailable: false,
        message: "已更新到 v0.1.17",
      })
    vi.mocked(applyUpdate).mockRejectedValue(new Error("socket hang up"))
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole("button", { name: /更新到 abc1234/ }))
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("socket hang up"))
    await waitFor(() => expect(screen.getByText("更新成功")).toBeTruthy(), { timeout: 4000 })
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.getAllByText("v0.1.17")).toHaveLength(2)
    confirm.mockRestore()
  })

  test("shows a persisted update error after reload", async () => {
    vi.mocked(getUpdateStatus).mockResolvedValue({ ...state, phase: "failed", error: "代理连接超时" })
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    expect((await screen.findByRole("alert")).textContent).toContain("代理连接超时")
  })

  test("refreshes the version badge after an update status action", async () => {
    let checked = false
    vi.mocked(getUpdateStatus).mockImplementation(async () =>
      checked ? { ...state, currentVersion: "0.1.17", updateAvailable: false } : state,
    )
    vi.mocked(checkForUpdates).mockResolvedValue({ ...state, currentVersion: "0.1.17", updateAvailable: false })
    render(
      <MemoryRouter>
        <VersionBadge />
        <UpdatePage />
      </MemoryRouter>,
    )
    await screen.findByRole("link", { name: /v0\.1\.16/ })
    checked = true
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }))
    await waitFor(() => expect(screen.getByRole("link", { name: /v0\.1\.17/ })).toBeTruthy())
  })

  test("disables source updates in runtime images", async () => {
    vi.mocked(getUpdateStatus).mockResolvedValue({ ...state, sourceUpdateSupported: false })
    render(
      <MemoryRouter>
        <UpdatePage />
      </MemoryRouter>,
    )
    expect((await screen.findByText(/容器镜像/)).textContent).toContain("容器镜像")
    expect((screen.getByRole("button", { name: /更新到 abc1234/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})
