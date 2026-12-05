/**
 * 把 cordis 的日志接到 stdout/stderr。
 *
 * ## 为什么必须显式装 exporter
 *
 * cordis 的 `LoggerService` 构造时**默认只挂了一个内存 exporter**（存最近
 * 1000 条到 `buffer`），**不会**打印到终端。若不装自己的 exporter，插件所有
 * 日志（包括 `[openai-gateway] 已监听 …` 与各 provider 的告警）都会石沉大海
 * —— 用户看到的是「启动了但什么都不输出」，排查时毫无抓手。
 *
 * ## level 的语义（照抄 cordis，别凭直觉）
 *
 * `Logger` 给每个方法固定了数值：`error=0` / `info=1` / `warn=2` / `debug=3`，
 * 而过滤条件是 `(exporter.levels.default ?? 1) < level ⇒ 跳过`。注意
 * **cordis 的默认阈值是 1**，也就是默认只放 error 与 info、**把 warn 挡掉**
 * —— 这与多数人直觉相反，所以这里显式给阈值，不依赖它的默认值。
 */

/**
 * 让 stdout/stderr 的写入失败**不再拖垮进程**。
 *
 * ## 为什么必须做（真实故障复盘）
 *
 * systemd 把 `StandardOutput/StandardError` 设为 `append:<文件>` 时，Node 的
 * `process.stdout` / `process.stderr` 是**同步写文件**的 `SyncWriteStream`。
 * 磁盘写满（ENOSPC）或管道断开（EPIPE）时，底层写入失败会向该流 **异步 emit
 * `'error'`**；若没有任何监听器，Node 会把它当成未捕获异常
 * （`throw er; // Unhandled 'error' event`）**直接让进程退出**。
 *
 * 后果：磁盘一满，我们每次 `console.log` 都触发一次崩溃 → systemd 3 秒重启 →
 * 再崩，形成崩溃循环，整站（管理界面 + `/v1` 网关）持续 502，即便业务代码毫无问题。
 *
 * 修法只针对**日志 I/O**：给两条标准流挂一个 `'error'` 监听器吞掉写失败。日志丢
 * 几行无所谓，但**绝不能因为「打印日志」把整个网关打死**。这是唯一能兜住异步
 * `'error'` 事件的方式 —— 用 try/catch 包 `console.log` 是无效的（那是异步事件，
 * 不在同步调用栈里）。
 *
 * 备注：真正的磁盘满仍应通过监控/清理解决；这里只保证「写不进去日志」时服务降级
 * 而非全挂。
 */
export function hardenStdStreams() {
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream || typeof stream.on !== "function") continue
    if ((stream as { __c2aHardened?: boolean }).__c2aHardened) continue
    ;(stream as { __c2aHardened?: boolean }).__c2aHardened = true
    stream.on("error", () => {
      /* 写盘满（ENOSPC）/ 管道断（EPIPE）等：吞掉，避免 Unhandled 'error' 崩溃 */
    })
  }
}

/** 日志级别名 → exporter 阈值（值越大放行越多）。 */
const THRESHOLDS = {
  silent: -1,
  error: 0,
  // 2 = 放行 error(0) / info(1) / warn(2)；cordis 的默认 1 会吞掉 warn。
  info: 2,
  debug: 3,
}

/**
 * 解析目标阈值。
 *
 * @param env - 进程环境变量。
 * @returns 阈值；非法值回退到 `info`（不因一个拼错的变量而静默丢日志）。
 */
export function resolveLogLevel(env = process.env) {
  const raw = env.LOG_LEVEL?.trim().toLowerCase()
  if (raw === undefined || raw === "") return THRESHOLDS.info
  return THRESHOLDS[raw] ?? THRESHOLDS.info
}

/** 时间戳：`HH:MM:SS.mmm`，本地时区，够看又不啰嗦。 */
function stamp() {
  const now = new Date()
  const pad = (value, width = 2) => String(value).padStart(width, "0")
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
}

/**
 * 装一个 stdout/stderr exporter。
 *
 * `warn` 与 `error` 走 stderr（容器里便于单独收集），其余走 stdout。
 *
 * @returns disposer。
 */
export function installLogger(ctx, env = process.env) {
  const threshold = resolveLogLevel(env)
  return ctx.logger.exporter({
    levels: { default: threshold },
    colors: 0,
    export(message) {
      const { type, name, args } = message
      const text = args
        .map((arg) => {
          if (arg instanceof Error) return arg.stack ?? arg.message
          if (typeof arg === "string") return arg
          try {
            return JSON.stringify(arg)
          } catch {
            return String(arg)
          }
        })
        .join(" ")
      const line = `${stamp()} ${type.toUpperCase().padEnd(5)} [${name}] ${text}`
      if (type === "error" || type === "warn") console.error(line)
      else console.log(line)
    },
  })
}
