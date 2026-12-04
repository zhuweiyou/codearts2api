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
import { readBody, jsonBody } from "./http/body.ts"
import { serveFrontend } from "./modules/frontend/frontend.controller.ts"
import { createGatewayController } from "./modules/gateway/gateway.controller.ts"
import { providerIds, readGatewayState } from "./modules/gateway/gateway.service.ts"
import { send, sendAdmin, sendAdminJson } from "./http/security.ts"
import { createModelsController } from "./modules/models/models.controller.ts"
import { createModelsService } from "./modules/models/models.service.ts"
import { createOAuthRelay } from "./modules/oauth-relay/oauth-relay.controller.ts"

import { createAccountNotes } from "./modules/account-notes/account-notes.service.ts"
import { readAccountUsageToday } from "./modules/dashboard/account-usage-today.ts"
import {
  captureLoginScreenshot,
  runBrowserCookieLogin,
  sendLoginInput,
} from "./modules/browser-login/browser-login.service.ts"
import {
  createAutoDisable502Service,
  createCredentialResolver,
  isHttp502Error,
} from "./modules/auto-disable/auto-disable-502.service.ts"
import { createCreditsCacheService } from "./modules/credits-cache/credits-cache.service.ts"
import { createRaccoonProxyController } from "./modules/raccoon-proxy/raccoon-proxy.controller.ts"
import { createRaccoonProxyPoolService } from "./modules/raccoon-proxy/raccoon-proxy.service.ts"
import { APP_VERSION } from "./generated/version.ts"
import { CARRIER_PATH, JET_HUB_ENDPOINT, JET_HUB_PATH, rpcEnvelope } from "./core/upstream.ts"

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
  const raccoonProxyPool =
    host.raccoonProxyPool ??
    (await (async () => {
      const svc = createRaccoonProxyPoolService({
        home: host.home,
        logger,
        resolveCredential: createCredentialResolver(host.ctx),
      })
      await svc.load()
      return svc
    })())
  const raccoonProxyAdmin = createRaccoonProxyController({ service: raccoonProxyPool })
  const autoDisable502 =
    host.autoDisable502 ??
    createAutoDisable502Service({
      home: host.home,
      logger,
      resolveCredential: createCredentialResolver(host.ctx),
      disableAccount: async (accountId) => {
        const route = host.routes?.get?.(JET_HUB_PATH)
        if (route === undefined) return
        await route.fetch(
          new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              rpcEnvelope("account.update", { accountId, patch: { enabled: false } }, "auto-disable-502"),
            ),
          }),
        )
      },
    })
  const creditsCache = createCreditsCacheService({
    home: host.home,
    logger,
    onHttp502Account: ({ provider, accountId, error }) =>
      autoDisable502.disableAccountOn502({ provider, accountId, reason: `积分查询返回 502：${error}` }),
    onAccountSuccess: ({ accountId }) => autoDisable502.resetAccountCounter(accountId),
  })
  await creditsCache.load()
  const adminAuthEnabled = options.adminAuth !== false

  /** 管理密钥（读到就不变；null 表示鉴权已关闭）。 */
  let adminKey = typeof options.adminKey === "string" && options.adminKey !== "" ? options.adminKey : null
  if (adminAuthEnabled && adminKey === null) {
    const { loadOrCreateAdminKey } = await import("./modules/auth/auth.service.ts")
    const loaded = await loadOrCreateAdminKey(host.home)
    adminKey = loaded.value
    if (loaded.generated) {
      logger?.info?.("[admin-auth] 已生成管理密钥（不打印明文，请用下面的文件路径查看）")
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
  const rawAdminRpc = async (method, payload, tag) => {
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
    if (parsed?.result?.error !== undefined) {
      const errObj = parsed.result.error
      const message = typeof errObj === "object" && errObj !== null && "message" in errObj ? errObj.message : errObj
      throw new Error(String(message))
    }
    if (parsed?.result?.value === undefined) throw new Error(parsed?.result?.message ?? "空响应")
    return parsed.result.value
  }
  const adminRpc = async (method, payload, tag) => {
    if (method === "credits.balances") {
      return creditsCache.query(payload ?? {}, (nextPayload) =>
        nextPayload?.force === true
          ? raccoonProxyPool.runWithBalanceBypass(() => rawAdminRpc(method, nextPayload, tag))
          : rawAdminRpc(method, nextPayload, tag),
      )
    }
    return rawAdminRpc(method, payload, tag)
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

  // 验证码载体页（需管理会话：避免未登录即可驱动上游 handler）
  app.all(
    CARRIER_PATH,
    adminGuard,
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
      "/admin/raccoon-proxy/api",
    ],
    adminGuard,
  )
  app.use(protectedApi)

  // 调用方管理：只路由 API（/admin/callers/api）。页面由前端 SPA 提供，
  // 避免 caller-admin 里的旧独立页（PAGE_PATH=/admin/callers）抢先响应 SPA 路由。
  const adminApi = express.Router()
  // ⚠️ jsonBody 只挂在**自有 POST 路由**上，不能 use 全局：全局会提前消费请求体，
  // 破坏 oauth-relay 回放等读取原始 body 的路由（实测会返回 V8 原生解析错误）。
  adminApi.use("/callers/api", adminGuard, callerAdmin.router)
  adminApi.use("/dashboard/api", adminGuard, dashboardAdmin.router)
  adminApi.use("/models/api", adminGuard, modelsAdmin.router)
  adminApi.use("/oauth-relay", adminGuard, oauthRelay.replayRouter)

  // nginx auth_request 探针：仅已登录管理会话返回 200，用于保护 /admin/login-view/（noVNC）。
  adminApi.get("/login-view-auth", adminGuard, (_request, response) => {
    response.sendStatus(200)
  })
  // 账号备注（我们自己的存储，键为凭据 ref）
  const accountNotes = createAccountNotes({ home: host.home })
  adminApi.get("/account-notes", adminGuard, async (_request: any, response: any) => {
    sendAdminJson(response, 200, { notes: await accountNotes.list() })
  })
  adminApi.post("/account-notes", adminGuard, jsonBody(), async (request: any, response: any) => {
    const ref = String(request.body?.ref ?? "").trim()
    const note = String(request.body?.note ?? "")
    try {
      sendAdminJson(response, 200, { ok: true, notes: await accountNotes.set(ref, note) })
    } catch (error) {
      sendAdminJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  // 「今日已用」（本地 ledger，实时）：上游余额滞后时供展示侧并列显示。
  adminApi.get("/account-usage-today", adminGuard, async (_request: any, response: any) => {
    sendAdminJson(response, 200, { usage: await readAccountUsageToday(host.home) })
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
          ? await adminRpc(
              "account.create",
              { provider: "doubao", mode: "cookie", cookie: result.cookie },
              "browser-login",
            )
          : await adminRpc(`${realm}.addAccount`, { cookie: result.cookie }, "browser-login")
      const accountId = (value && (value.accountId ?? value.value?.accountId ?? value.saved?.accountId)) || undefined
      if (task) Object.assign(task, { ok: true, message: "已建号", accountId: String(accountId ?? "") })
    } catch (error) {
      if (task) Object.assign(task, { ok: false, message: error instanceof Error ? error.message : String(error) })
    } finally {
      if (task) task.running = false
    }
  }

  adminApi.post("/browser-login", adminGuard, jsonBody(), (request: any, response: any) => {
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
  adminApi.post("/browser-login/input", adminGuard, jsonBody(), async (request: any, response: any) => {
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
  adminApi.use("/raccoon-proxy/api", adminGuard, raccoonProxyAdmin.router)
  app.use("/admin", adminApi)
  app.use("/relay", adminGuard, oauthRelay.relayRouter)

  const CREDITS_INVALIDATING_METHODS = new Set([
    "account.add",
    "account.delete",
    "account.import",
    "account.restore",
    "account.refresh",
    "credits.claimAll",
    "onboarding.claim",
  ])

  // Jet Hub 管理 RPC
  app.all(
    JET_HUB_PATH,
    adminGuard,
    a(async (req, res) => {
      const webRequest = await toWebRequest(req, urlOf(req).href)
      let parsedRpc: any = null
      if ((req.method ?? "GET").toUpperCase() === "POST") {
        try {
          parsedRpc = await webRequest.clone().json()
        } catch {
          parsedRpc = null
        }
      }

      if (
        parsedRpc &&
        parsedRpc.method === JET_HUB_ENDPOINT &&
        parsedRpc.payload &&
        parsedRpc.payload.method === "credits.balances"
      ) {
        const rpcId = parsedRpc.rpcId ?? "rpc"
        try {
          const value = await creditsCache.query(parsedRpc.payload.payload ?? {}, async (nextPayload) => {
            const runUpstream = async () => {
              const upstreamReq = new Request(urlOf(req).href, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(rpcEnvelope("credits.balances", nextPayload ?? {}, rpcId)),
              })
              const upstreamRes = await host.handleRpc(JET_HUB_PATH, upstreamReq)
              if (upstreamRes === undefined) throw new Error("Jet Hub 端点未注册")
              const upstreamJson: any = await upstreamRes.json()
              if (upstreamJson?.result?.ok === true) return upstreamJson.result.value
              const errMsg = upstreamJson?.result?.error?.message ?? upstreamJson?.result?.error ?? "积分查询失败"
              throw new Error(String(errMsg))
            }
            return nextPayload?.force === true ? raccoonProxyPool.runWithBalanceBypass(runUpstream) : runUpstream()
          })
          sendAdminJson(res, 200, { type: "server-response", rpcId, result: { ok: true, value } })
        } catch (err: any) {
          sendAdminJson(res, 200, {
            type: "server-response",
            rpcId,
            result: { ok: false, error: { message: err?.message ?? String(err) } },
          })
        }
        return
      }

      const rpcMethodForBypass =
        parsedRpc?.method === JET_HUB_ENDPOINT && typeof parsedRpc?.payload?.method === "string"
          ? parsedRpc.payload.method
          : ""
      const outcome =
        rpcMethodForBypass === "credits.claimAll" || rpcMethodForBypass === "onboarding.claim"
          ? await raccoonProxyPool.runWithBalanceBypass(() => host.handleRpc(JET_HUB_PATH, webRequest))
          : await host.handleRpc(JET_HUB_PATH, webRequest)
      if (outcome === undefined) {
        sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
        return
      }

      if (parsedRpc?.method === JET_HUB_ENDPOINT && typeof parsedRpc?.payload?.method === "string") {
        const rpcMethod = parsedRpc.payload.method
        const rpcPayload = parsedRpc.payload.payload ?? {}
        if (CREDITS_INVALIDATING_METHODS.has(rpcMethod)) {
          const provider = typeof rpcPayload.provider === "string" ? rpcPayload.provider : undefined
          const deletedId =
            rpcMethod === "account.delete" && typeof rpcPayload.accountId === "string"
              ? rpcPayload.accountId
              : undefined
          creditsCache.invalidateProvider(provider, deletedId)
        } else if (rpcMethod === "account.test" && typeof rpcPayload.accountId === "string") {
          try {
            const testJson: any = await outcome.clone().json()
            const val = testJson?.result?.value
            const msg = val?.ok === false ? val?.message : testJson?.result?.error?.message
            if (isHttp502Error(msg)) {
              const provider = typeof rpcPayload.provider === "string" ? rpcPayload.provider : undefined
              await autoDisable502.disableAccountOn502({
                accountId: rpcPayload.accountId,
                provider,
                reason: `账号测试返回 502：${msg}`,
              })
            } else if (val?.ok === true) {
              autoDisable502.resetAccountCounter(rpcPayload.accountId)
            }
          } catch {
            /* 忽略非 JSON 响应 */
          }
        }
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
