import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { test } from "vite-plus/test"

import { hardenStdStreams } from "../src/core/logger.ts"

/**
 * 回归：磁盘写满时 stdout 的 `ENOSPC` 会以异步 `'error'` 事件冒泡。若无监听器，
 * Node 会 `throw er; // Unhandled 'error' event` 让进程崩溃。hardenStdStreams 必须
 * 给标准流挂上监听器，使这类写失败不再逃逸成未捕获异常。
 */
test("hardenStdStreams 为 stdout/stderr 挂 error 监听器并吞掉写失败", () => {
  const originalOut = process.stdout
  const originalErr = process.stderr
  const out = new EventEmitter() as any
  const err = new EventEmitter() as any
  Object.defineProperty(process, "stdout", { value: out, configurable: true })
  Object.defineProperty(process, "stderr", { value: err, configurable: true })
  try {
    hardenStdStreams()
    assert.ok(out.listenerCount("error") >= 1, "stdout 应已挂 error 监听器")
    assert.ok(err.listenerCount("error") >= 1, "stderr 应已挂 error 监听器")

    // 模拟 ENOSPC：emit 'error' 不应抛（有监听器即被吞）。
    const enospc = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    assert.doesNotThrow(() => out.emit("error", enospc))
    assert.doesNotThrow(() => err.emit("error", enospc))

    // 幂等：重复调用不叠加监听器。
    const before = out.listenerCount("error")
    hardenStdStreams()
    assert.equal(out.listenerCount("error"), before)
  } finally {
    Object.defineProperty(process, "stdout", { value: originalOut, configurable: true })
    Object.defineProperty(process, "stderr", { value: originalErr, configurable: true })
  }
})
