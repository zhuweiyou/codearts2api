/**
 * 对外 HTTP 服务 —— 基于 **Express** 的路由编排层。
 * 具体职责在 `src/http/*`：security / body / admin-login / gateway / frontend。
 * 管理端 handler（dashboard/callers/models/oauth-relay）以 Express 中间件方式挂载；
 * `/v1/*` 仍以原始 handler 调用（streaming + caller-gate 记账保持不变）。
 */
import { createServer } from "node:http"

import cookieParser from "cookie-parser"
import express from "express"

import { LoginThrottle } from "./modules/auth/auth.service.ts"
import { createErrorHandler } from "./http/error.ts"
import { createCallersController } from "./modules/callers/callers.controller.ts"
import { createCallersService } from "./modules/callers/callers.service.ts"
import { createDashboardController } from "./modules/dashboard/dashboard.controller.ts"
import { createAdminGuard } from "./http/admin-guard.ts"
import { createAuthRouter } from "./modules/auth/login.controller.ts"
import { readBody } from "./http/body.ts"
import { serveFrontend } from "./modules/frontend/frontend.controller.ts"
import { createGatewayController } from "./modules/gateway/gateway.controller.ts"
import { providerIds, readGatewayState } from "./modules/gateway/gateway.service.ts"
import { send, sendAdmin, sendAdminJson } from "./http/security.ts"
import { createModelsController } from "./modules/models/models.controller.ts"
import { createModelsService } from "./modules/models/models.service.ts"
import { createOAuthRelay } from "./modules/oauth-relay/oauth-relay.controller.ts"
import { createUpdateController } from "./modules/update/update.controller.ts"
import { createAccountNotes } from "./modules/account-notes/account-notes.service.ts"
import {
  captureLoginScreenshot,
  runBrowserCookieLogin,
  sendLoginInput,
} from "./modules/browser-login/browser-login.service.ts"
import { APP_VERSION } from "./generated/version.ts"
import { CARRIER_PATH, JET_HUB_PATH, rpcEnvelope } from "./core/upstream.ts"

/** node req/res ↔ WHATWG Request/Response 适配。 */
async function toWebRequest(request, href) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const item of value) headers.append(key, item)
    else headers.set(key, value as string)
  }
  const method = request.method ?? "GET"
  const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request)
  return new Request(href, { method, headers, body, ...(body === undefined ? {} : { duplex: "half" }) })
}

async function sendWebResponse(response, web) {
  const headers = {}
  web.headers.forEach((value, key) => {
    headers[key] = value
  })
  response.writeHead(web.status, headers)
  response.end(Buffer.from(await web.arrayBuffer()))
}

/**
 * 创建 HTTP 服务。
 * @param host { logger, home, routes, handleRpc, ctx }
 * @param options { logger, proxyGateway, adminAuth, adminKey, callerGate, upstreamTimeoutMs }
 */
export async function createHttpServer(host, options: any = {}) {
  const proxyGateway = options.proxyGateway === true
  const callerGate = options.callerGate ?? null
  const logger = options.logger
  const callersService = createCallersService({ home: host.home, logger })
  const callerAdmin = createCallersController({ service: callersService })
  const oauthRelay = createOAuthRelay({ logger })
  const adminAuthEnabled = options.adminAuth !== false

  /** 管理密钥（读到就不变；null 表示鉴权已关闭）。 */
  let adminKey = typeof options.adminKey === "string" && options.adminKey !== "" ? options.adminKey : null
  if (adminAuthEnabled && adminKey === null) {
    const { loadOrCreateAdminKey } = await import("./modules/auth/auth.service.ts")
    const loaded = await loadOrCreateAdminKey(host.home)
    adminKey = loaded.value
    if (loaded.generated) {
      logger?.info?.(`[admin-auth] 已生成管理密钥（仅本次打印，之后请查看文件）：${loaded.value}`)
      logger?.info?.(`[admin-auth] 密钥文件：${loaded.path}`)
    } else if (loaded.fromEnv) {
      logger?.info?.("[admin-auth] 管理密钥取自 CODEARTS2API_ADMIN_KEY 环境变量")
    } else {
      logger?.info?.(`[admin-auth] 管理密钥文件：${loaded.path}`)
    }
  } else if (!adminAuthEnabled) {
    logger?.warn?.(
      "[admin-auth] ⚠️ 管理端鉴权已被 CODEARTS2API_ADMIN_AUTH=0 关闭 —— /admin 与 /api/jet-hub 对任何能访问该端口的人开放。",
    )
  }
  const adminKeyEnabled = () => adminAuthEnabled && typeof adminKey === "string" && adminKey !== ""

  // 管理端 RPC（dashboard/models 共用）：直接打在插件路由上，不走网络。
  const adminRpc = async (method, payload, tag) => {
    const route = host.routes.get(JET_HUB_PATH)
    if (route === undefined) throw new Error("jet-hub 路由未注册")
    const web = await route.fetch(
      new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcEnvelope(method, payload ?? {}, tag)),
      }),
    )
    const parsed = await web.json()
    if (parsed?.result?.error !== undefined) throw new Error(String(parsed.result.error))
    if (parsed?.result?.value === undefined) throw new Error(parsed?.result?.message ?? "空响应")
    return parsed.result.value
  }

  const dashboardAdmin = createDashboardController({
    dataDir: host.home,
    rpc: (method, payload) => adminRpc(method, payload, "dashboard"),
    gateway: async () => {
      const state = await readGatewayState(host)
      return { ok: state?.running === true && state?.enabled !== false, gateway: state, providers: providerIds(host) }
    },
    logger,
  })
  const modelsService = createModelsService({ rpc: (method, payload) => adminRpc(method, payload, "models"), logger })
  const modelsAdmin = createModelsController({ service: modelsService })
  const updateAdmin = options.updateService ? createUpdateController({ service: options.updateService }) : null

  const throttle = new LoginThrottle()
  const { proxyToGateway } = createGatewayController({
    host,
    callerGate,
    logger,
    upstreamTimeoutMs: options.upstreamTimeoutMs,
  })
  const authRouter = createAuthRouter({ adminKeyEnabled, adminKey, throttle, logger })
  const adminGuard = createAdminGuard({ adminKeyEnabled, adminKey, throttle })

  const app = express()
  app.disable("x-powered-by")
  // 大小写敏感：防止 /API/JET-HUB、/ADMIN/... 之类的变体绕过路由级鉴权；
  // 受保护前缀另有 caseSensitive:false 的兜底中间件（见下方 protectedApi）。
  app.set("case sensitive routing", true)
  app.use(cookieParser())

  const urlOf = (req) => new URL(req.originalUrl ?? req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`)
  const a = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next)
  }
  // 健康检查（无鉴权）
  app.get(
    "/healthz",
    a(async (req, res) => {
      const gateway = await readGatewayState(host)
      sendAdminJson(res, 200, {
        ok: true,
        version: APP_VERSION,
        home: host.home,
        routes: [...host.routes.keys()],
        providers: providerIds(host),
        proxyGateway,
        adminAuth: adminKeyEnabled(),
        gateway,
      })
    }),
  )

  // 登录 / 登出 / 会话（公开）
  app.use("/admin", authRouter)

  // 首页与 /admin 等价 → /admin/
  app.get("/", (req, res) => sendAdmin(res, 302, "", { location: "/admin/" }))

  // /v1/* 反代（自带 Bearer 鉴权；保留 streaming + caller-gate）
  app.use("/v1", (req, res, next) => {
    if (!proxyGateway) {
      sendAdminJson(res, 404, {
        error: {
          message:
            "/v1/* 在本端口不可用：已通过 PROXY_GATEWAY=0 关闭反代。请改为直连插件网关（默认 127.0.0.1:8326，地址见 /healthz），或去掉 PROXY_GATEWAY=0 后重启。",
          type: "invalid_request_error",
          code: "proxy_disabled",
        },
      })
      return
    }
    proxyToGateway(req, res, urlOf(req)).catch(next)
  })

  // 验证码载体页（放行）
  app.all(
    CARRIER_PATH,
    a(async (req, res) => {
      const outcome = await host.handleRpc(CARRIER_PATH, await toWebRequest(req, urlOf(req).href))
      if (outcome === undefined) {
        send(res, 404, "载体页未注册")
        return
      }
      await sendWebResponse(res, outcome)
    }),
  )

  // 受保护前缀的大小写不敏感兜底：Express 路由 case-sensitive 后，大写变体不会被下面的小写
  // 路由命中，但也绝不能落到 SPA；这里统一按前缀跑鉴权中间件（仍返回 401/302，而不是 200 页面）。
  const protectedApi = express.Router({ caseSensitive: false })
  protectedApi.use(
    [
      "/api/jet-hub",
      "/relay",
      "/admin/callers/api",
      "/admin/dashboard/api",
      "/admin/models/api",
      "/admin/oauth-relay",
      "/admin/update/api",
    ],
    adminGuard,
  )
  app.use(protectedApi)

  // 调用方管理：只路由 API（/admin/callers/api）。页面由前端 SPA 提供，
  // 避免 caller-admin 里的旧独立页（PAGE_PATH=/admin/callers）抢先响应 SPA 路由。
  const adminApi = express.Router()
  adminApi.use("/callers/api", adminGuard, callerAdmin.router)
  adminApi.use("/dashboard/api", adminGuard, dashboardAdmin.router)
  adminApi.use("/models/api", adminGuard, modelsAdmin.router)
  adminApi.use("/oauth-relay", adminGuard, oauthRelay.replayRouter)
  if (updateAdmin) adminApi.use("/update/api", adminGuard, updateAdmin.router)
  // nginx auth_request 探针：仅已登录管理会话返回 200，用于保护 /admin/login-view/（noVNC）。
  adminApi.get("/login-view-auth", adminGuard, (_request, response) => {
    response.sendStatus(200)
  })
  // 账号备注（我们自己的存储，键为凭据 ref）
  const accountNotes = createAccountNotes({ home: host.home })
  adminApi.get("/account-notes", adminGuard, async (_request: any, response: any) => {
    sendAdminJson(response, 200, { notes: await accountNotes.list() })
  })
  adminApi.post("/account-notes", adminGuard, async (request: any, response: any) => {
    const ref = String(request.body?.ref ?? "").trim()
    const note = String(request.body?.note ?? "")
    try {
      sendAdminJson(response, 200, { ok: true, notes: await accountNotes.set(ref, note) })
    } catch (error) {
      sendAdminJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  // 服务器端「浏览器一键登录」：今日（国内/国际）/ 豆包。
  // 起 chromium 打开登录页 → 后台内嵌画面里登录 → CDP 读回 cookie → 走上游入库 RPC。
  // 立即返回，登录在后台跑；前端轮询 /screenshot 显示画面、/status 判断完成。
  type Realm = "today" | "todayintl" | "doubao"
  const loginTasks = new Map<Realm, { running: boolean; ok?: boolean; message?: string; accountId?: string }>()
  const validRealm = (value: unknown): value is Realm =>
    value === "today" || value === "todayintl" || value === "doubao"

  const finishBrowserLogin = async (realm: Realm) => {
    const task = loginTasks.get(realm)
    try {
      const result = await runBrowserCookieLogin(realm, { display: process.env.DISPLAY, timeoutMs: 240_000 })
      if (!result) {
        if (task) Object.assign(task, { ok: false, message: "登录未完成（超时或窗口已关闭）" })
        return
      }
      const value =
        realm === "doubao"
          ? await adminRpc("account.create", { provider: "doubao", mode: "cookie", cookie: result.cookie }, "browser-login")
          : await adminRpc(`${realm}.addAccount`, { cookie: result.cookie }, "browser-login")
      const accountId =
        (value && (value.accountId ?? value.value?.accountId ?? value.saved?.accountId)) || undefined
      if (task) Object.assign(task, { ok: true, message: "已建号", accountId: String(accountId ?? "") })
    } catch (error) {
      if (task) Object.assign(task, { ok: false, message: error instanceof Error ? error.message : String(error) })
    } finally {
      if (task) task.running = false
    }
  }

  adminApi.post("/browser-login", adminGuard, (request: any, response: any) => {
    const realm = request.body?.realm
    if (!validRealm(realm)) {
      sendAdminJson(response, 400, { error: "realm 必须是 today / todayintl / doubao" })
      return
    }
    const existing = loginTasks.get(realm)
    if (existing?.running) {
      sendAdminJson(response, 200, { started: true, alreadyRunning: true })
      return
    }
    loginTasks.set(realm, { running: true })
    void finishBrowserLogin(realm)
    sendAdminJson(response, 200, { started: true })
  })

  adminApi.get("/browser-login/status", adminGuard, (request: any, response: any) => {
    const realm = request.query?.realm
    if (!validRealm(realm)) {
      sendAdminJson(response, 400, { error: "realm 不合法" })
      return
    }
    sendAdminJson(response, 200, loginTasks.get(realm) ?? { running: false })
  })

  // 内嵌登录画面：截取服务器登录页当前帧（PNG base64）
  adminApi.get("/browser-login/screenshot", adminGuard, async (request: any, response: any) => {
    const realm = request.query?.realm
    if (!validRealm(realm)) {
      sendAdminJson(response, 400, { error: "realm 不合法" })
      return
    }
    const data = await captureLoginScreenshot(realm)
    sendAdminJson(response, 200, { ok: data !== undefined, image: data ?? null })
  })

  // 内嵌登录画面：转发点击/按键（扫码一般不需要；用于「同意并继续」等按钮）
  adminApi.post("/browser-login/input", adminGuard, async (request: any, response: any) => {
    const realm = request.body?.realm
    if (!validRealm(realm)) {
      sendAdminJson(response, 400, { error: "realm 不合法" })
      return
    }
    const input = request.body?.input
    if (!input || (input.type !== "click" && input.type !== "key")) {
      sendAdminJson(response, 400, { error: "input 不合法" })
      return
    }
    const ok = await sendLoginInput(realm, input)
    sendAdminJson(response, 200, { ok })
  })
  app.use("/admin", adminApi)
  app.use("/relay", adminGuard, oauthRelay.relayRouter)

  // Jet Hub 管理 RPC
  app.all(
    JET_HUB_PATH,
    adminGuard,
    a(async (req, res) => {
      const outcome = await host.handleRpc(JET_HUB_PATH, await toWebRequest(req, urlOf(req).href))
      if (outcome === undefined) {
        sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
        return
      }
      await sendWebResponse(res, outcome)
    }),
  )

  // 前端 dist/（assets + SPA 回退）
  app.use(
    a(async (req, res, next) => {
      if (await serveFrontend(req, res, urlOf(req).pathname)) return
      next()
    }),
  )

  // 404
  app.use((req, res) => {
    if (!res.headersSent) sendAdminJson(res, 404, { error: "not found" })
  })

  // 统一错误处理
  app.use(createErrorHandler(logger))

  return createServer(app)
}
