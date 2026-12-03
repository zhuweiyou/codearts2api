import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Context } from "@deepseek-ai/cordis"

const { BuddyAuth } = await import("../node_modules/dsh-providers-hub/lib/buddy-auth.js")
const { ClineAuth } = await import("../node_modules/dsh-providers-hub/lib/cline-auth.js")
const { LobsteraiAuth } = await import("../node_modules/dsh-providers-hub/lib/lobsterai-auth.js")
const { QoderAuth } = await import("../node_modules/dsh-providers-hub/lib/qoder-auth.js")
const { TraeAuth } = await import("../node_modules/dsh-providers-hub/lib/trae-auth.js")
const { RaccoonAuth } = await import("../node_modules/dsh-providers-hub/lib/raccoon-auth.js")
const { CODEBUDDY } = await import("../node_modules/dsh-providers-hub/lib/product.js")
const { CLINE } = await import("../node_modules/dsh-providers-hub/lib/cline-product.js")
const { QODER } = await import("../node_modules/dsh-providers-hub/lib/qoder-product.js")
const { buildClineCredential, parseClineTokenPayload } = await import("../node_modules/dsh-providers-hub/lib/cline.js")
const { buildQoderCredential, parseQoderTokenPayload } = await import("../node_modules/dsh-providers-hub/lib/qoder.js")

const jwt = (expSeconds: number) =>
  `${Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")}.${Buffer.from(
    JSON.stringify({ exp: expSeconds }),
  ).toString("base64url")}.sig`

function setup() {
  const ctx = new Context()
  const store = new Map<string, string>()
  ctx.provide("credentials", {
    resolve: async (ref: unknown) => {
      const key = typeof ref === "string" ? ref : String((ref as { name?: unknown })?.name ?? ref)
      const value = store.get(key)
      return value === undefined ? undefined : { value, source: "test" }
    },
    describe: async (ref: unknown) => {
      const key = typeof ref === "string" ? ref : String((ref as { name?: unknown })?.name ?? ref)
      return { configured: store.has(key), writable: true }
    },
    set: async (ref: unknown, value: string) => {
      const key = typeof ref === "string" ? ref : String((ref as { name?: unknown })?.name ?? ref)
      store.set(key, value)
    },
  } as never)
  return { ctx, store }
}

function poolFor(provider: string, ref: string) {
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
  return {
    updates,
    pool: {
      listAccounts: async () => [
        {
          id: `${provider}-stale`,
          provider,
          credentialRef: ref,
          enabled: true,
          refreshable: false,
        },
      ],
      updateAccount: async (id: string, patch: Record<string, unknown>) => {
        updates.push({ id, patch })
      },
    },
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const inLeadWindow = () => String(Date.now() + 5 * 60_000)

test("Buddy 的凭据仍可续期时，不因账号池旧标记 refreshable=false 而跳过", async () => {
  const { ctx, store } = setup()
  store.set(
    "BUDDY_ACCOUNT_STALE",
    JSON.stringify({
      access_token: "AT",
      refresh_token: "RT",
      expires_at: String(Date.now() + 3_600_000),
      refresh_expires_at: String(Date.now() + 86_400_000),
      user_id: "u1",
    }),
  )
  const { pool } = poolFor("buddy", "BUDDY_ACCOUNT_STALE")
  let calls = 0
  const auth = new BuddyAuth(ctx, {
    product: CODEBUDDY,
    fetcher: (async () => {
      calls += 1
      return json({
        code: 0,
        data: { accessToken: "AT2", refreshToken: "RT2", expiresAt: String(Date.now() + 7_200_000) },
      })
    }) as typeof fetch,
  })

  await auth.refreshAll(pool)

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("BUDDY_ACCOUNT_STALE")!).access_token, "AT2")
})

test("Cline 的凭据仍可续期时，不因账号池旧标记 refreshable=false 而跳过", async () => {
  const { ctx, store } = setup()
  const credential = buildClineCredential(
    parseClineTokenPayload({
      success: true,
      data: {
        accessToken: "workos:tok-1",
        refreshToken: "ref-1",
        expiresAt: inLeadWindow(),
        userInfo: { clineUserId: "usr-1" },
      },
    }),
    CLINE,
  )
  store.set("CLINE_ACCOUNT_STALE", JSON.stringify(credential))
  const { pool } = poolFor("cline", "CLINE_ACCOUNT_STALE")
  let calls = 0
  const auth = new ClineAuth(ctx, {
    product: CLINE,
    fetcher: (async () => {
      calls += 1
      return json({
        success: true,
        data: { accessToken: "workos:tok-2", refreshToken: "ref-2", expiresAt: "2030-01-01T00:00:00Z" },
      })
    }) as typeof fetch,
  })

  await auth.refreshAll(pool)

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("CLINE_ACCOUNT_STALE")!).access_token, "workos:tok-2")
})

test("LobsterAI 的凭据仍可续期时，不因账号池旧标记 refreshable=false 而跳过", async () => {
  const { ctx, store } = setup()
  store.set(
    "LOBSTERAI_ACCOUNT_STALE",
    JSON.stringify({
      access_token: "AT",
      refresh_token: "RT",
      expires_at: inLeadWindow(),
      uid: "uid-1",
      user_id: "user-1",
      nickname: "n",
    }),
  )
  const { pool } = poolFor("lobsterai", "LOBSTERAI_ACCOUNT_STALE")
  let calls = 0
  const auth = new LobsteraiAuth(ctx, {
    fetcher: (async (url: unknown) => {
      if (String(url).includes("api-overmind.youdao.com")) {
        return json({ data: { value: { version: "2026.9.4" } }, code: 0 })
      }
      calls += 1
      return json({ code: 0, data: { accessToken: "AT2", refreshToken: "RT2", expiresIn: 3600 } })
    }) as typeof fetch,
  })

  await auth.refreshAll(pool)

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("LOBSTERAI_ACCOUNT_STALE")!).access_token, "AT2")
})

test("Qoder 的凭据仍可续期时，不因账号池旧标记 refreshable=false 而跳过", async () => {
  const { ctx, store } = setup()
  const credential = buildQoderCredential(parseQoderTokenPayload({ token: "tok", refresh_token: "ref" }), {
    machineId: "m-1",
  })
  store.set("QODER_ACCOUNT_STALE", JSON.stringify(credential))
  const { pool } = poolFor("qoder", "QODER_ACCOUNT_STALE")
  let calls = 0
  const auth = new QoderAuth(ctx, {
    product: QODER,
    fetcher: (async () => {
      calls += 1
      return json({ device_token: "tok-2", refresh_token: "ref-2" })
    }) as typeof fetch,
  })

  await auth.refreshAll(pool)

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("QODER_ACCOUNT_STALE")!).access_token, "tok-2")
})

test("TRAE 的凭据仍可续期时，不因账号池旧标记 refreshable=false 而跳过", async () => {
  const { ctx, store } = setup()
  store.set(
    "TRAE_ACCOUNT_STALE",
    JSON.stringify({
      access_token: "AT",
      refresh_token: "RT",
      expires_at: inLeadWindow(),
      uid: "uid-1",
      machine_id: "a".repeat(32),
      device_id: "c".repeat(32),
    }),
  )
  const { pool } = poolFor("trae", "TRAE_ACCOUNT_STALE")
  let calls = 0
  const auth = new TraeAuth(ctx, {
    fetcher: (async () => {
      calls += 1
      return json({
        Result: {
          Token: "AT2",
          RefreshToken: "RT2",
          TokenExpireAt: Date.now() + 7_200_000,
          RefreshExpireAt: Date.now() + 30 * 86_400_000,
        },
      })
    }) as typeof fetch,
  })

  await auth.refreshAll(pool)

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("TRAE_ACCOUNT_STALE")!).access_token, "AT2")
})

test("Raccoon 的凭据仍可续期时，不因账号池旧标记 refreshable=false 而跳过", async () => {
  const { ctx, store } = setup()
  store.set(
    "RACCOON_ACCOUNT_STALE",
    JSON.stringify({
      access_token: jwt(Math.floor(Date.now() / 1000) - 60),
      refresh_token: "RT",
    }),
  )
  const { pool } = poolFor("raccoon", "RACCOON_ACCOUNT_STALE")
  let calls = 0
  const auth = new RaccoonAuth(ctx, {
    fetcher: (async () => {
      calls += 1
      return json({
        code: 0,
        data: {
          access_token: jwt(Math.floor(Date.now() / 1000) + 10_800),
          refresh_token: "RT2",
        },
      })
    }) as typeof fetch,
  })

  await auth.refreshAll(pool)

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("RACCOON_ACCOUNT_STALE")!).refresh_token, "RT2")
})
