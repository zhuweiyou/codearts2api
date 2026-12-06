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
import {
  createAutoDisable502Service,
  createCredentialResolver,
  isHttp502Error,
} from "./modules/auto-disable/auto-disable-502.service.ts"
import { createCreditsCacheService } from "./modules/credits-cache/credits-cache.service.ts"
import { createRaccoonProxyController } from "./modules/raccoon-proxy/raccoon-proxy.controller.ts"
import { createRaccoonProxyPoolService } from "./modules/raccoon-proxy/raccoon-proxy.service.ts"
import { createDumateController } from "./modules/dumate/dumate.controller.ts"
import { createDumateService } from "./modules/dumate/dumate.service.ts"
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
  const dumateService = createDumateService({
    home: host.home,
    logger,
    prefixes: host.pluginPrefixes,
    reload: () => host.reloadDumate?.() ?? Promise.resolve(),
  })
  const dumateAdmin = createDumateController({ service: dumateService })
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
  const modelsService = createModelsService({
    rpc: (method, payload) => adminRpc(method, payload, "models"),
    logger,
    // DuMate 的模型开关必须写插件自己的 state.json（上游黑名单对它零作用）。
    dumate: dumateService,
  })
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
      "/admin/dumate/api",
      "/admin/oauth-relay",
      "/admin/raccoon-proxy/api",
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
  adminApi.use("/dumate/api", adminGuard, dumateAdmin.router)
  adminApi.use("/oauth-relay", adminGuard, oauthRelay.replayRouter)
  adminApi.use("/raccoon-proxy/api", adminGuard, raccoonProxyAdmin.router)
  app.use("/admin", adminApi)

  /**
   * 第三方插件注册的**前缀** API（当前只有 `dsh-dumate-provider` 的
   * `/api/dumate-provider`）。
   *
   * ## 为什么不重写这些能力
   *
   * 插件把那套东西全写好了：`GET /state` 一次给出账号 + 积分 + 模型 + 冷却 +
   * 用量，`POST /account/checkin` 领签到积分，`POST /models` 开关模型，
   * `POST /cooldown/clear` 取消冷却，`POST /balance/refresh` 回源刷新余额。
   * 本仓库若自己再实现一遍，协议一漂移就是两套行为。所以这里**只做转发**：
   * 插件用 `webServer.register({kind:'prefix', path, handler})` 挂上来，
   * 我们把它接到 Express，并套同一个 `adminGuard`。
   *
   * ⚠️ 鉴权**必须在这里**加：插件的 handler 自己只有一层「回环 Host +
   * 同源」的结构性 fence（见插件 `src/fence.js`），那挡不住已经能访问本端口
   * 的人；而管理密钥才是本服务真正的边界。
   *
   * ⚠️ 挂载顺序：必须在 SPA 回退与 `/admin` 之后、且用 `app.use` 的前缀形式
   * （Express 的 `use('/api/x', fn)` 会剥掉前缀再交给 fn —— 而插件的 handler
   * 自己按**完整** URL 取 pathname，故这里用 raw path 手动透传，不交给 Express
   * 重写 req.url）。
   */
  for (const [prefix, handler] of host.pluginPrefixes ?? new Map()) {
    app.use(prefix, adminGuard, (request, response) => {
      /**
       * ⚠️ **必须把前缀还回去**：Express 的 `app.use(prefix, fn)` 会**剥掉**前缀
       * 并改写 `req.url`（交出 `/state`）。而插件的 handler 自己按**完整**
       * pathname 解析：
       *
       * ```js
       * const path = new URL(req.url).pathname.replace(/^\/api\/dumate-provider\/?/, "")
       * const key = routeKey(req.method, path)   // → "GET_state"
       * ```
       *
       * 少了这一句它会拿到 `/state` ⇒ `replace` 不命中 ⇒ key 算成 `GET_/state`
       * ⇒ 回 `{"ok":false,"error":"unknown route GET /state"}` 且 HTTP 404。
       * （真实踩过：`/admin/dumate/api/state` 一切正常，但插件前缀全 404，很容易
       * 误判成「插件没注册 handler」。）
       */
      const original = String(request.url ?? "")
      if (!original.startsWith(prefix)) request.url = prefix + original
      void Promise.resolve(handler(request, response)).catch((error: any) => {
        logger?.warn?.(`[plugin-api] ${prefix} 处理失败：${String(error?.message ?? error)}`)
        if (!response.headersSent) {
          response.statusCode = 500
          response.setHeader("content-type", "application/json; charset=utf-8")
          response.end(JSON.stringify({ ok: false, error: "plugin handler failed" }))
        }
      })
    })
    logger?.info?.(`[plugin-api] 已挂载第三方插件前缀 ${prefix}（adminGuard 保护）`)
  }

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
