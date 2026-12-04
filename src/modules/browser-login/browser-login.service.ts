/**
 * 服务器端「浏览器一键登录」：起本机 Chromium 打开登录页，用户在自己能看到的窗口里
 * 正常登录（扫码/手机号/密码），我们轮询 CDP `Storage.getCookies` 读回该域 Cookie，
 * 再交给上游已有的「粘贴 Cookie 建号」RPC 入库。
 *
 * 这样 Today（国内/国际）、豆包 等只支持「复制 Cookie」的渠道，普通用户无需碰 F12。
 *
 * ⚠️ 只做「读 Cookie + 转发」，不解析、不校验、不落盘任何 Cookie：
 *    真正的语义校验与入库仍在上游（today.addAccount / account.create mode=cookie）。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { randomUUID } from "node:crypto"

export type BrowserLoginRealm = "today" | "todayintl" | "doubao"

interface RealmSpec {
  /** 登录页 */
  loginUrl: string
  /** 精确匹配的 cookie 域（去掉前导点、小写比较） */
  cookieHost: string
  /** 登录完成的判据：这些 cookie 名都出现才算登录成功 */
  requiredCookies: string[]
}

const REALMS: Record<BrowserLoginRealm, RealmSpec> = {
  today: {
    loginUrl: "https://todayai.cn",
    cookieHost: "todayai.cn",
    requiredCookies: ["__Secure-better-auth.session_token"],
  },
  todayintl: {
    loginUrl: "https://today.ai",
    cookieHost: "today.ai",
    requiredCookies: ["__Secure-better-auth.session_token"],
  },
  doubao: {
    loginUrl: "https://www.doubao.com/chat/",
    cookieHost: "doubao.com",
    requiredCookies: ["sessionid"],
  },
}

const LOGIN_TIMEOUT_MS = 240_000
const POLL_MS = 800
const CDP_TIMEOUT_MS = 15_000

// ── 极简 CDP（复用 Node 内置 WebSocket，零第三方依赖）──
interface CdpLike {
  send(method: string, params?: unknown): Promise<any>
  close(): void
}

async function connectCdp(wsUrl: string): Promise<CdpLike> {
  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP 连接超时")), CDP_TIMEOUT_MS)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      resolve()
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      reject(new Error("CDP 连接失败"))
    })
  })
  ws.addEventListener("message", (event: MessageEvent) => {
    let msg: any
    try {
      msg = JSON.parse(typeof event.data === "string" ? event.data : "")
    } catch {
      return
    }
    const id = Number(msg?.id)
    const slot = pending.get(id)
    if (!slot) return
    pending.delete(id)
    if (msg?.error) slot.reject(new Error(String(msg.error.message ?? "CDP 错误")))
    else slot.resolve(msg.result)
  })
  return {
    send(method, params = {}) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, CDP_TIMEOUT_MS)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolve(v)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          },
        })
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
    close() {
      try {
        ws.close()
      } catch {
        // ignore
      }
    },
  }
}

async function waitForDevtoolsPort(proc: ChildProcess, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let buffer = ""
  return await new Promise<number>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString()
      const match = /DevTools listening on ws:\/\/[^\s]+:(\d+)\//.exec(buffer)
      if (match) {
        cleanup()
        resolve(Number(match[1]))
      }
    }
    const onExit = () => {
      cleanup()
      reject(new Error("浏览器进程提前退出"))
    }
    // spawn 失败（如缺少 Chromium/ENOENT）会发 error；不监听会成为未捕获异常崩进程。
    const onError = (err: Error) => {
      cleanup()
      reject(new Error(`无法启动浏览器：${err.message}（请安装 Chromium 或设置 ZCODE_CHROME_PATH）`))
    }
    proc.once("error", onError)
    const timer = setInterval(() => {
      if (Date.now() > deadline) {
        cleanup()
        reject(new Error("等待浏览器调试端口超时"))
      }
    }, 200)
    const cleanup = () => {
      clearInterval(timer)
      proc.stderr?.off("data", onData)
      proc.off("exit", onExit)
      proc.off("error", onError)
    }
    proc.stderr?.on("data", onData)
    proc.once("exit", onExit)
  })
}

async function readCookieHeader(cdp: CdpLike, spec: RealmSpec): Promise<string | undefined> {
  let result: any
  try {
    result = await cdp.send("Storage.getCookies", {})
  } catch {
    return undefined
  }
  const cookies = result?.cookies
  if (!Array.isArray(cookies)) return undefined
  const wanted = new Set(spec.requiredCookies)
  const picked = new Map<string, string>()
  for (const entry of cookies) {
    if (!entry || typeof entry !== "object") continue
    if (typeof entry.value !== "string" || entry.value.length === 0) continue
    const domain = typeof entry.domain === "string" ? entry.domain.replace(/^\./, "").toLowerCase() : ""
    if (domain !== spec.cookieHost) continue
    if (wanted.has(entry.name)) picked.set(entry.name, entry.value)
  }
  for (const name of wanted) if (!picked.has(name)) return undefined
  return [...picked.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}

export interface BrowserLoginResult {
  realm: BrowserLoginRealm
  cookie: string
}

export interface BrowserLoginOptions {
  chromiumPath?: string
  executable?: string
  display?: string | undefined
  timeoutMs?: number
}

/**
 * 起浏览器 → 等用户在窗口里登录 → 读回 cookie。
 * 用户关窗或超时返回 `undefined`（不是错误）。
 */
export async function runBrowserCookieLogin(
  realm: BrowserLoginRealm,
  options: BrowserLoginOptions = {},
): Promise<BrowserLoginResult | undefined> {
  const spec = REALMS[realm]
  if (!spec) throw new Error(`未知的浏览器登录渠道：${realm}`)
  const executable = options.executable || process.env.ZCODE_CHROME_PATH || options.chromiumPath || "/usr/bin/chromium"
  let profileDir = ""
  let proc: ReturnType<typeof spawn> | undefined
  let cdp: CdpLike | undefined
  try {
    profileDir = await mkdtemp(join(tmpdir(), `c2a-browser-login-${realm}-`))
    const port = 9000 + Math.floor(Math.random() * 900)
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-features=Translate",
      "--lang=zh-CN",
      "--window-size=1024,800",
      spec.loginUrl,
    ]
    proc = spawn(executable, args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...(options.display ? { DISPLAY: options.display } : {}) },
      detached: process.platform !== "win32",
    })
    // 常驻 no-op error 监听：waitForDevtoolsPort 结束后若再发生 error（kill/pty），不能因为无监听崩进程。
    proc.on("error", () => {})
    const child = proc
    const realPort = await waitForDevtoolsPort(child, 20_000)
    // 登记活动会话，供「后台内嵌登录界面」截图/输入复用同一个浏览器。
    liveSessions.set(realm, { realm, port: realPort, proc: child })
    // 拉取页面目标，连到页面级 websocket（Storage.getCookies 走浏览器级更稳，二选一都试）
    const version = (await fetch(`http://127.0.0.1:${realPort}/json/version`).then((r) => r.json())) as {
      webSocketDebuggerUrl?: string
    }
    const browserWs = String(version?.webSocketDebuggerUrl ?? "")
    if (!browserWs) throw new Error("拿不到浏览器 CDP 地址")
    cdp = await connectCdp(browserWs)
    const deadline = Date.now() + (options.timeoutMs ?? LOGIN_TIMEOUT_MS)
    while (Date.now() < deadline) {
      if (proc && proc.exitCode !== null) return undefined
      const cookie = await readCookieHeader(cdp, spec)
      if (cookie) return { realm, cookie }
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
    return undefined
  } finally {
    const current = liveSessions.get(realm)
    if (current?.proc === proc) liveSessions.delete(realm)
    cdp?.close()
    if (proc) {
      try {
        proc.kill("SIGTERM")
        if (process.platform !== "win32" && proc.pid !== undefined) {
          try {
            process.kill(-proc.pid, "SIGTERM")
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
    if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {})
  }
}

export const BROWSER_LOGIN_REALMS = Object.keys(REALMS) as BrowserLoginRealm[]

export function randomLoginTicket(): string {
  return randomUUID()
}

// ── 活动登录会话注册表（供「后台内嵌登录画面」截图/输入）──
interface LiveSession {
  realm: BrowserLoginRealm
  port: number
  proc: ChildProcess
}

const liveSessions = new Map<BrowserLoginRealm, LiveSession>()

/** 当前某渠道是否有正在进行的服务器登录浏览器。 */
export function activeBrowserLogin(realm: BrowserLoginRealm): boolean {
  const live = liveSessions.get(realm)
  return live !== undefined && live.proc.exitCode === null
}

/** 连到某渠道正在运行的登录浏览器（页面级 CDP）。 */
async function connectLivePage(realm: BrowserLoginRealm): Promise<CdpLike | undefined> {
  const live = liveSessions.get(realm)
  if (!live || live.proc.exitCode !== null) return undefined
  const targets = (await fetch(`http://127.0.0.1:${live.port}/json`).then((r) => r.json())) as Array<{
    type?: string
    webSocketDebuggerUrl?: string
  }>
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
  if (!page?.webSocketDebuggerUrl) return undefined
  return await connectCdp(page.webSocketDebuggerUrl)
}

/** 截取当前登录页面的一帧 PNG（base64）。无活动会话返回 undefined。 */
export async function captureLoginScreenshot(realm: BrowserLoginRealm): Promise<string | undefined> {
  const cdp = await connectLivePage(realm)
  if (!cdp) return undefined
  try {
    await cdp.send("Page.enable", {}).catch(() => undefined)
    const shot = (await cdp.send("Page.captureScreenshot", { format: "png" })) as { data?: string }
    return typeof shot?.data === "string" ? shot.data : undefined
  } catch {
    return undefined
  } finally {
    cdp.close()
  }
}

/** 把用户在内嵌画面上的点击/按键转发给登录页面（扫码一般不需要，仅「同意」等按钮）。 */
export async function sendLoginInput(
  realm: BrowserLoginRealm,
  input: { type: "click"; x: number; y: number } | { type: "key"; key: string },
): Promise<boolean> {
  const cdp = await connectLivePage(realm)
  if (!cdp) return false
  try {
    if (input.type === "click") {
      const base = { x: Math.round(input.x), y: Math.round(input.y), button: "left", clickCount: 1 }
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base })
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base })
    } else {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: input.key })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: input.key })
    }
    return true
  } catch {
    return false
  } finally {
    cdp.close()
  }
}
