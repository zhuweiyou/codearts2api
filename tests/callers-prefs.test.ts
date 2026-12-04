/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { afterEach, test } from "vite-plus/test"

import { readAutoOn, writeAutoOn } from "../web/utils/callers-prefs.ts"

afterEach(() => window.localStorage.clear())

test("无 key 默认开启", () => {
  assert.equal(readAutoOn(), true)
})

test("旧 key(c2-rec-auto) 不再影响新 key", () => {
  window.localStorage.setItem("c2-rec-auto", "0")
  assert.equal(readAutoOn(), true)
  assert.equal(window.localStorage.getItem("c2a-rec-auto"), null)
})

test("新 key 优先（新=0 时即使旧=1 也判为关闭）", () => {
  window.localStorage.setItem("c2a-rec-auto", "0")
  window.localStorage.setItem("c2-rec-auto", "1")
  assert.equal(readAutoOn(), false)
})

test("writeAutoOn(false) 写新 key", () => {
  writeAutoOn(false)
  assert.equal(window.localStorage.getItem("c2a-rec-auto"), "0")
})

test("writeAutoOn(true) 清理新 key", () => {
  window.localStorage.setItem("c2a-rec-auto", "0")
  writeAutoOn(true)
  assert.equal(window.localStorage.getItem("c2a-rec-auto"), null)
})
