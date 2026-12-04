/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { test, vi } from "vite-plus/test"

test("旧主题 key(c2-theme) 不再迁移", async () => {
  vi.resetModules()
  window.localStorage.clear()
  window.localStorage.setItem("c2-theme", "dark")

  const mod = await import("../web/store/theme.ts")

  assert.equal(window.localStorage.getItem("c2a-theme"), null)
  assert.equal(window.localStorage.getItem("c2-theme"), "dark")
  assert.equal(mod.useThemeStore.getState().theme, "auto")
})

test("无旧 key 时默认 auto，且不产生新 key", async () => {
  vi.resetModules()
  window.localStorage.clear()
  const mod = await import("../web/store/theme.ts")
  assert.equal(mod.useThemeStore.getState().theme, "auto")
  assert.equal(window.localStorage.getItem("c2a-theme"), null)
})
