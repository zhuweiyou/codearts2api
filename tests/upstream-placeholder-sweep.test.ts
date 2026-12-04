import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "vite-plus/test"

/**
 * 守卫 PR #48 审查 P0：登录占位收口必须用上游 `loginCredentialLanded()` 的三态判据，
 * 且仅确证 `no` 时才删；绝不能回退到「resolve 抛错/空值即视为无凭据」的旧逻辑（不可逆误删）。
 *
 * 这个测试锁的是**打过补丁后的上游产物**（构建/测试前由 apply-upstream-patches 应用）。
 */
const lib = readFileSync(
  join(import.meta.dirname, "..", "node_modules", "dsh-providers-hub", "lib", "jet-hub-rpc.js"),
  "utf8",
)

test("占位收口使用三态凭据判据（loginCredentialLanded）而非 resolve 直判", () => {
  assert.ok(
    lib.includes("sweepAbandonedPlaceholderLogins"),
    "缺少占位收口函数（补丁未应用？）",
  )
  // 必须调用上游三态判定
  assert.ok(
    /loginCredentialLanded\s*\(/.test(lib),
    "占位收口必须复用 loginCredentialLanded 三态判据",
  )
  // 仅 non-'no' 保留（unknown 绝不删）
  assert.ok(
    /landed\s*!==\s*["']no["']/.test(lib) || /landed\s*===\s*["']no["']/.test(lib),
    "必须按三态结果决定是否清理（unknown 保留）",
  )
})

test("占位收口保留在途登录保护（浏览器 inFlight / OfficeAce pending）", () => {
  assert.ok(
    lib.includes("magicrewBrowserLoginInFlight.has(entry.id)"),
    "必须跳过正在进行的浏览器登录",
  )
  assert.ok(lib.includes("pendingOfficeAceState.has(entry.id)"), "必须跳过 OfficeAce 在途登录")
})
