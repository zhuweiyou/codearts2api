/**
 * Cordis `timer` 服务：把 `ctx.timeout` / `ctx.interval` / `ctx.throttle` /
 * `ctx.debounce` 混入上下文，并让定时器随 fiber 一起销毁。
 *
 * ## 为什么本仓库要自带一份
 *
 * 第三方插件（`dsh-dumate-provider`）的 `index.js` 是这样用的：
 *
 * ```js
 * ctx.inject(['timer'], scoped => scoped.effect(() => {
 *   const first = scoped.timeout(tick, 15_000)   // ← 方法在 ctx 上，不在 ctx.timer 上
 *   const every = scoped.interval(tick, TICK_MS)
 *   return () => { first(); every() }
 * }))
 * ```
 *
 * ⚠️ 第一版用 `ctx.provide("timer", { timeout, interval })` 就位 —— **报错**：
 *
 * ```
 * Error: cannot get property "timeout" without inject
 * ```
 *
 * 因为 cordis 的服务是挂在 `ctx.<serviceName>` 上的（`ctx.timer.timeout`），
 * 而插件要的是**混入**到上下文本身的 `ctx.timeout`。混入必须走 `ctx.mixin()`
 * （见 cordis `lib/index.js` 的 `ReflectService`）。`@deepseek-ai/cordis-plugin-timer`
 * 就是干这件事的，但它不是本仓库的依赖（在 DSH 自己的 node_modules 里），
 * 所以这里按它**逐行等价**实现一份。
 *
 * ## 语义要点（与上游实现一致，别简化）
 *
 * - 两种调用形态：`timeout(fn, ms)` 返回 disposer；`timeout(ms)` 返回 Promise。
 *   插件用的是前者（要 disposer 做 effect 清理）。
 * - 所有定时器都包在 `ctx.effect()` 里 ⇒ fiber 销毁时自动 clear，不需要调用方
 *   自己记。
 * - **不 `unref()`**：与上游实现保持一致。宿主的 `close()` 走根 fiber 级联
 *   dispose，会把它们全部清掉，故不会拖住进程退出。
 */

import { Service } from "@deepseek-ai/cordis"

/** 混入到 ctx 上的方法名（与上游 `cordis-plugin-timer` 逐字一致）。 */
const MIXINS = ["timeout", "interval", "throttle", "debounce", "setTimeout", "setInterval"] as const

type AnyFunction = (...args: any[]) => any

/**
 * `Promise.withResolvers` 的最小替代。
 *
 * ⚠️ 本仓库的 tsconfig `lib` 不含 ES2024，直接写 `Promise.withResolvers` 会让
 * `build:server`（tsc）报 TS2550 而**整体不产出** —— 症状是「改了代码但运行时
 * 还是旧行为」（dist-server 没更新）。这里自己造，语义一致。
 */
function defer<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

export class TimerService extends Service {
  constructor(ctx: any) {
    super(ctx, "timer")
    ctx.mixin("timer", MIXINS)
  }

  /** @deprecated 用 `ctx.timeout()`；保留只为兼容旧插件。 */
  setTimeout(callback: AnyFunction, delay: number) {
    return this.timeout(callback, delay)
  }

  /** @deprecated 用 `ctx.interval()`；保留只为兼容旧插件。 */
  setInterval(callback: AnyFunction, delay: number) {
    return this.interval(callback, delay)
  }

  timeout(...args: any[]): any {
    const callback = typeof args[0] === "function" ? args.shift() : undefined
    const delay = args[0]
    if (callback) {
      let dispose: () => void = () => {}
      dispose = (this as any).ctx.effect(() => {
        const timer = setTimeout(() => {
          dispose()
          callback()
        }, delay)
        return () => clearTimeout(timer)
      }, "ctx.timeout()")
      return dispose
    }
    const { promise, resolve, reject } = defer<void>()
    const dispose = (this as any).ctx.effect(() => {
      const timer = setTimeout(resolve, delay)
      return () => {
        clearTimeout(timer)
        reject(new Error("Context has been disposed"))
      }
    }, "ctx.timeout()")
    return promise.finally(dispose)
  }

  interval(...args: any[]): any {
    const callback = typeof args[0] === "function" ? args.shift() : undefined
    const delay = args[0]
    if (callback) {
      return (this as any).ctx.effect(() => {
        const timer = setInterval(callback, delay)
        return () => clearInterval(timer)
      }, "ctx.interval()")
    }
    // 异步迭代器形态：插件没用，但保持与上游同形，避免它哪天用上时静默失效。
    let done: { kind: "return" | "throw"; value?: unknown; reason?: unknown } | undefined
    const tasks: Array<{ resolve: (v: any) => void; reject: (e: any) => void }> = []
    let dispose: () => void = () => {}
    dispose = (this as any).ctx.effect(() => {
      const timer = setInterval(() => {
        tasks.shift()?.resolve({ done: false, value: undefined })
      }, delay)
      return () => {
        clearInterval(timer)
        if (done) return
        done = { kind: "throw", reason: new Error("Context has been disposed") }
        for (const task of tasks.splice(0)) task.reject(done.reason)
      }
    }, "ctx.interval()")
    return {
      next: () => {
        if (!done) {
          const task = defer<any>()
          tasks.push(task)
          return task.promise
        }
        if (done.kind === "return") return Promise.resolve({ done: true, value: done.value })
        return Promise.reject(done.reason)
      },
      return: (value: unknown) => {
        if (!done) done = { kind: "return", value }
        for (const task of tasks.splice(0)) task.resolve({ done: true, value })
        dispose()
        return Promise.resolve({ done: true, value })
      },
      throw: (reason: unknown) => {
        if (!done) done = { kind: "throw", reason }
        for (const task of tasks.splice(0)) task.reject(reason)
        dispose()
        return Promise.resolve({ done: true, value: undefined })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
  }

  /** 共享的调度骨架：一个 timer 槽 + 随 fiber 销毁。 */
  private schedule(label: string, trigger: (args: any[]) => any) {
    let timer: NodeJS.Timeout | undefined
    let disposed = false
    const dispose = (this as any).ctx.effect(
      () => () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
      },
      label,
    )
    const wrapper = ((...args: any[]) => {
      if (disposed) return
      if (timer !== undefined) clearTimeout(timer)
      timer = trigger(args)
    }) as AnyFunction & { dispose: () => void }
    wrapper.dispose = dispose
    return wrapper
  }

  /** 节流：首次立即执行，之后按 delay 收尾。 */
  throttle(callback: AnyFunction, delay: number, noTrailing?: boolean) {
    let lastCall = -Infinity
    const execute = (...args: any[]) => {
      lastCall = Date.now()
      callback(...args)
    }
    return this.schedule("ctx.throttle()", (args: any[]) => {
      const remaining = delay - Date.now() + lastCall
      if (remaining <= 0) execute(...args)
      else if (!noTrailing) return setTimeout(execute, remaining, ...args)
      return undefined
    })
  }

  /** 防抖：停止触发 delay 之后执行。 */
  debounce(callback: AnyFunction, delay: number) {
    return this.schedule("ctx.debounce()", (args: any[]) => setTimeout(callback, delay, ...args))
  }
}

export default TimerService
