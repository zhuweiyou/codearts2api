/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, expect, test, vi } from "vite-plus/test"

vi.mock("../web/hooks/useCallersData", () => ({
  useCallersData: () => ({
    data: { groups: [], keys: [] },
    records: null,
    loadError: null,
    filter: { caller: "", model: "", status: "" },
    setFilter: vi.fn(),
    days: [],
    daysOpen: false,
    setDaysOpen: vi.fn(),
    toggleDay: vi.fn(),
    applyPreset: vi.fn(),
    refresh: vi.fn(),
    autoOn: false,
    toggleAuto: vi.fn(),
    autoBusy: false,
    autoErr: "",
    lastAt: 0,
    fresh: {},
    autoBlock: () => "off",
    modelCandidates: [],
  }),
}))

import CallersPage from "../web/pages/callers/index"

afterEach(cleanup)

test("独立调用方页面不再伪装成没有 Tab 控件的 tabpanel", () => {
  render(
    <MemoryRouter>
      <CallersPage />
    </MemoryRouter>,
  )

  expect(screen.getByRole("heading", { name: "调用方", level: 1 })).toBeTruthy()
  expect(screen.queryByRole("tabpanel")).toBeNull()
})
