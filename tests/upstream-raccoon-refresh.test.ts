import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Context } from "@deepseek-ai/cordis"

const authModule = "../node_modules/dsh-providers-hub/lib/raccoon-auth.js"
const { RaccoonAuth, RefreshTokenExpiredError } = await import(authModule)

const jwt = (expSeconds: number) =>
  `${Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")}.${Buffer.from(
    JSON.stringify({ exp: expSeconds }),
  ).toString("base64url")}.sig`

const credential = (refreshToken: string) =>
  JSON.stringify({
    access_token: jwt(Math.floor(Date.now() / 1000) - 60),
    refresh_token: refreshToken,
  })

function setup(fetcher: typeof fetch) {
  const ctx = new Context()
  const store = new Map<string, string>()
  ctx.provide("credentials", {
    resolve: async (ref: string) => {
      const value = store.get(ref)
      return value === undefined ? undefined : { value, source: "test" }
    },
    set: async (ref: string, value: string) => {
      store.set(ref, value)
    },
  } as never)
  return { auth: new RaccoonAuth(ctx, { fetcher }), store }
}

const success = (refreshToken: string) =>
  new Response(
    JSON.stringify({
      code: 0,
      data: {
        access_token: jwt(Math.floor(Date.now() / 1000) + 10_800),
        refresh_token: refreshToken,
      },
    }),
    { status: 200 },
  )

test("同一账号的并发续期只发送一次请求，避免轮换令牌竞态", async () => {
  let calls = 0
  let releaseFirst!: (response: Response) => void
  const firstResponse = new Promise<Response>((resolve) => {
    releaseFirst = resolve
  })
  const { auth, store } = setup((async () => {
    calls += 1
    return calls === 1 ? firstResponse : success("second-refresh")
  }) as typeof fetch)
  store.set("RACCOON_ACCOUNT_RACE", credential("first-refresh"))

  const first = auth.refreshAccountCredential("RACCOON_ACCOUNT_RACE")
  await new Promise((resolve) => setImmediate(resolve))
  const second = auth.refreshAccountCredential("RACCOON_ACCOUNT_RACE")
  await new Promise((resolve) => setImmediate(resolve))
  releaseFirst(success("latest-refresh"))
  await Promise.all([first, second])

  assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get("RACCOON_ACCOUNT_RACE")!).refresh_token, "latest-refresh")
})

test("不同账号的续期互不阻塞", async () => {
  let releaseFirst!: (response: Response) => void
  const firstResponse = new Promise<Response>((resolve) => {
    releaseFirst = resolve
  })
  let firstCalls = 0
  const { auth, store } = setup((async (_url: string | URL | Request, init?: RequestInit) => {
    if (String(init?.body).includes("refresh-a")) {
      firstCalls += 1
      return firstResponse
    }
    return success("refresh-b-new")
  }) as typeof fetch)
  store.set("RACCOON_ACCOUNT_A", credential("refresh-a"))
  store.set("RACCOON_ACCOUNT_B", credential("refresh-b"))

  const first = auth.refreshAccountCredential("RACCOON_ACCOUNT_A")
  await new Promise((resolve) => setImmediate(resolve))
  let secondFinished = false
  const second = auth.refreshAccountCredential("RACCOON_ACCOUNT_B").then(() => {
    secondFinished = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(secondFinished, true)

  releaseFirst(success("refresh-a-new"))
  await Promise.all([first, second])
  assert.equal(firstCalls, 1)
})

test("并发续期失败时所有调用者收到同一失败，且临时错误不标记失效", async () => {
  let calls = 0
  let releaseFirst!: (response: Response) => void
  const firstResponse = new Promise<Response>((resolve) => {
    releaseFirst = resolve
  })
  const { auth, store } = setup((async () => {
    calls += 1
    return firstResponse
  }) as typeof fetch)
  store.set("RACCOON_ACCOUNT_FAIL", credential("valid-refresh"))
  const account = {
    id: "raccoon-fail",
    provider: "raccoon",
    credentialRef: "RACCOON_ACCOUNT_FAIL",
    enabled: true,
    refreshable: true,
  }
  const pool = {
    updateAccount: async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(account, patch)
    },
  }

  const first = auth.refreshAccountCredential("RACCOON_ACCOUNT_FAIL", pool, account.id)
  await new Promise((resolve) => setImmediate(resolve))
  const second = auth.refreshAccountCredential("RACCOON_ACCOUNT_FAIL", pool, account.id)
  await new Promise((resolve) => setImmediate(resolve))
  releaseFirst(
    new Response(JSON.stringify({ code: 500, message: "临时失败，请稍后重试，不要重新登录" }), { status: 500 }),
  )
  const results = await Promise.allSettled([first, second])

  assert.equal(calls, 1)
  assert.equal(results[0]?.status, "rejected")
  assert.equal(results[1]?.status, "rejected")
  assert.equal(results[0]?.reason.message, results[1]?.reason.message)
  assert.equal(account.refreshable, true)
})

test("刷新令牌确认失效后标记需重新登录，但旧标记不会形成永久单向门", async () => {
  let calls = 0
  const { auth, store } = setup((async () => {
    calls += 1
    return new Response(JSON.stringify({ code: 200003, message: "auth fail" }), { status: 200 })
  }) as typeof fetch)
  store.set("RACCOON_ACCOUNT_EXPIRED", credential("revoked-refresh"))
  const account = {
    id: "raccoon-expired",
    provider: "raccoon",
    credentialRef: "RACCOON_ACCOUNT_EXPIRED",
    enabled: true,
    refreshable: true,
  }
  const pool = {
    listAccounts: async () => [account],
    updateAccount: async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(account, patch)
    },
  }

  await assert.rejects(
    auth.refreshAccountCredential("RACCOON_ACCOUNT_EXPIRED", pool, account.id),
    RefreshTokenExpiredError,
  )
  assert.equal(account.refreshable, false)
  await auth.refreshAll(pool)
  assert.equal(calls, 2)
})

test("临时续期失败不标记为失效，后续定时器仍可重试", async () => {
  let calls = 0
  const { auth, store } = setup((async () => {
    calls += 1
    return calls === 1
      ? new Response(JSON.stringify({ code: 500, message: "temporary" }), { status: 500 })
      : success("valid-refresh-new")
  }) as typeof fetch)
  store.set("RACCOON_ACCOUNT_TEMP", credential("valid-refresh"))
  const account = {
    id: "raccoon-temp",
    provider: "raccoon",
    credentialRef: "RACCOON_ACCOUNT_TEMP",
    enabled: true,
    refreshable: true,
  }
  const pool = {
    listAccounts: async () => [account],
    updateAccount: async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(account, patch)
    },
  }

  await assert.rejects(auth.refreshAccountCredential("RACCOON_ACCOUNT_TEMP", pool, account.id))
  assert.equal(account.refreshable, true)
  await auth.refreshAll(pool)
  assert.equal(calls, 2)
  assert.equal(JSON.parse(store.get("RACCOON_ACCOUNT_TEMP")!).refresh_token, "valid-refresh-new")
})
