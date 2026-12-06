/**
 * DuMate（搭子）后端行为测试。
 *
 * 本模块的原则是**只转发、不重写**：每个管理动作都转给第三方插件自己的
 * `/api/dumate-provider/*` HTTP API。所以测试的重心是「转发是否准确」：
 * 路径、方法、请求体、以及插件返回的形状是否被正确折叠成前端要的字段。
 *
 * 守三条：
 *
 * 1. **转发准确性** —— 前端每个按钮都要落到插件的真实路由上（路径错了就是
 *    「点了没反应」；请求体错了就是「点了没生效」，两者都极难从界面发现）。
 * 2. **`foldState` 的字段契约** —— 前端按上游 `AccountCard` 渲染「凭据 / 有效期 /
 *    积分」，字段名对不上就是空白行。
 * 3. **插件不可用时的行为** —— 必须抛可读错误，而不是静默返回空数组（后者会让
 *    界面显示「没有账号」，用户以为账号丢了）。
 */

import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  createDumateService,
  credentialNamesFromState,
  foldState,
  normalizeCookie,
} from "../src/modules/dumate/dumate.service.ts"

/** 记录每次调用的假插件 handler。 */
function fakePlugin(replies: Record<string, any> = {}) {
  const calls: Array<{ method: string; url: string; body: any }> = []
  const handler = async (req: any, res: any) => {
    let raw = ""
    for await (const chunk of req) raw += String(chunk)
    const body = raw === "" ? undefined : JSON.parse(raw)
    const url = String(req.url)
    calls.push({ method: String(req.method), url, body })
    const key = `${String(req.method)} ${url.replace("/api/dumate-provider", "")}`
    const reply = replies[key]
    res.writeHead(reply?.status ?? 200)
    res.end(JSON.stringify(reply?.body ?? { ok: true }))
  }
  return { handler, calls, prefixes: new Map([["/api/dumate-provider", handler]]) }
}

async function makeService(replies: Record<string, any> = {}) {
  const home = await mkdtemp(join(tmpdir(), "c2a-dumate2-"))
  const fake = fakePlugin(replies)
  const service = createDumateService({ home, prefixes: fake.prefixes })
  return { home, service, fake }
}

test("normalizeCookie 把各种粘贴形状归一成 a=1; b=2", () => {
  assert.equal(normalizeCookie("BDUSS=abc; bce-user-info=x"), "BDUSS=abc; bce-user-info=x")
  assert.equal(normalizeCookie("Cookie: BDUSS=abc; x=1"), "BDUSS=abc; x=1")
  assert.equal(normalizeCookie("BDUSS=abc\nx=1"), "BDUSS=abc; x=1")
  assert.equal(normalizeCookie('[{"name":"BDUSS","value":"abc"}]'), "BDUSS=abc")
  assert.equal(normalizeCookie("  "), "")
  assert.equal(normalizeCookie(null), "")
})

test("foldState 把插件 /state 折成前端字段（凭据 / 有效期 / 积分）", () => {
  const folded = foldState(
    {
      accounts: [
        {
          id: "a1",
          name: "主号",
          enabled: true,
          hasCookie: true,
          tokenExpiresAt: 0,
          lastError: "",
          checkin: { ok: true, points: 200, at: 1700000000000 },
          balance: {
            remaining: 8099.37,
            used: 100,
            granted: 8199.37,
            at: 1700000000000,
            packages: [
              { remaining: 99.37, total: 100, expireAt: Date.now() + 864e5, active: true, name: "临期包" },
              { remaining: 8000, total: 8000, expireAt: 0, active: true, name: "永久包" },
            ],
          },
          cooldownUntil: 0,
        },
      ],
      models: [{ id: "model-text", label: "model-text", enabled: true, context: 1e6, maxOutput: 384000, vision: true }],
      settings: { autoCheckin: true },
      summary: { accountCount: 1 },
    },
    { expiryDays: 15, imminentDays: 5 },
  )
  const account = folded.accounts[0]
  // 凭据显示具体名称（没有传 credentialNames 时回退到账号名），不再是类型标签
  assert.equal(account.credentialRef, "主号")
  // access token 会自动续期
  assert.equal(account.refreshable, true)
  assert.equal(account.expiresAt, 0)
  assert.equal(account.credits?.remaining, 8099.37)
  // 逐包明细必须带过来（前端按分档窗口分「临期 / 长期 / 永久」）
  assert.equal(account.credits?.packages.length, 2)
  assert.equal(account.credits?.packages[0].name, "临期包")
  assert.equal(account.checkin?.todayDone, true)
  assert.equal(account.checkin?.points, 200)
  // 模型用插件的 label 作显示名
  assert.equal(folded.models[0].name, "model-text")
  assert.equal(folded.window.expiryDays, 15)
})

test("foldState 对缺 cookie 的账号给出明确凭据文案", () => {
  const folded = foldState({ accounts: [{ id: "a1", name: "x", hasCookie: false }] })
  assert.equal(folded.accounts[0].credentialRef, "x", "拿不到 ppfuid 时回退到账号名，不写类型标签")
  assert.equal(folded.accounts[0].credits, null)
})

/**
 * 凭据显示名：用户要求「显示具体名称，而不是 Cookie（BDUSS），而且不需要 title」。
 *
 * 名称来源必须是 `ppfuid`（百度账号稳定 UID），**不能**用 `BDUSS`（会话秘密）或
 * 插件给的打码昵称（实测 `*******1512`）。
 */
test("凭据名取 ppfuid 前 8 位，绝不泄漏 BDUSS", () => {
  const names = credentialNamesFromState({
    accounts: [
      {
        id: "a1",
        name: "*******1512",
        // 全假值：UID 用 `deadbeef`（不是任何真实百度账号），BDUSS 明写 SECRET 以便断言它没被带出来。
        cookie: "BAIDUID_BFESS=abc; ppfuid=deadbeefcafe; BDUSS=SECRET_TOKEN_VALUE; bce-sessionid=x",
      },
      { id: "a2", name: "备用号", cookie: "BDUSS=OTHER_SECRET" },
    ],
  })
  assert.equal(names.get("a1"), "百度账号 deadbeef")
  // 没有 ppfuid 时回退到账号名
  assert.equal(names.get("a2"), "备用号")
  // 任何情况下都不能把 BDUSS 摊进来
  for (const value of names.values()) {
    assert.equal(value.includes("SECRET"), false, `凭据名泄漏了 BDUSS：${value}`)
  }
})

test("foldState 用传入的凭据名覆盖默认值", () => {
  const folded = foldState(
    { accounts: [{ id: "a1", name: "*******1512", hasCookie: true }] },
    { expiryDays: 15, imminentDays: 5 },
    new Map([["a1", "百度账号 deadbeef"]]),
  )
  assert.equal(folded.accounts[0].credentialRef, "百度账号 deadbeef")
})

/**
 * 有效期来源：插件的 `tokenExpiresAt` 是 **access token** 的到期时刻
 * （`auth.js:122` 从 `result.expired_at` 解析，拿不到时 now+50min）。
 * 它会自动续期 ⇒ `refreshable` 必须是 true，界面才写「自动续期」。
 */
test("有效期是 access token 且标记为可自动续期", () => {
  const expiresAt = Date.now() + 50 * 60 * 1000
  const folded = foldState({ accounts: [{ id: "a1", name: "x", tokenExpiresAt: expiresAt }] })
  assert.equal(folded.accounts[0].expiresAt, expiresAt)
  assert.equal(folded.accounts[0].refreshable, true, "token 会自动续期，不能标成不可续期")
})

test("每个前端动作都转发到插件的真实路由与请求体", async () => {
  const { service, fake } = await makeService({
    "GET /state": { body: { ok: true, accounts: [], models: [], settings: {}, summary: {} } },
    "POST /account/update": { body: { ok: true, account: { id: "a1" } } },
    "POST /account/remove": { body: { ok: true } },
    "POST /account/test": { body: { ok: true, expiresAt: 123 } },
    "POST /account/checkin": { body: { ok: true, points: 200 } },
    "POST /checkin/all": { body: { ok: true, results: [{ accountId: "a1", ok: true, points: 200 }] } },
    "POST /balance/refresh": { body: { ok: true, results: [] } },
    "POST /cooldown/clear": { body: { ok: true, cleared: 1 } },
    "POST /models": { body: { ok: true, enabledCount: 21 } },
  })

  await service.state()
  await service.updateAccount("a1", { enabled: false })
  await service.removeAccount("a1")
  await service.retestAccount("a1")
  await service.checkinOne("a1")
  await service.checkinAll()
  await service.refreshBalance()
  await service.clearCooldown()
  await service.setModels({ modelIds: ["qwen3.5-27b"], disabled: true })

  const seen = fake.calls.map((call) => `${call.method} ${call.url.replace("/api/dumate-provider", "")}`)
  assert.deepEqual(
    seen,
    [
      "GET /state",
      "POST /account/update",
      "POST /account/remove",
      "POST /account/test",
      "POST /account/checkin",
      "POST /checkin/all",
      "POST /balance/refresh",
      "POST /cooldown/clear",
      "POST /models",
      // `setModels` 末尾会再读一次 `/state` 把最新目录返回给前端（模型弹窗据此刷新）
      "GET /state",
    ],
    "有一条动作没落到插件路由上（前端那个按钮就会点了没反应）",
  )

  // 请求体逐条核对：错一个字段就是「点了没生效」。
  assert.deepEqual(fake.calls[1].body, { id: "a1", enabled: false })
  assert.deepEqual(fake.calls[2].body, { id: "a1" })
  assert.deepEqual(fake.calls[3].body, { id: "a1" })
  assert.deepEqual(fake.calls[4].body, { id: "a1", force: true })
  // 全清冷却时**不能**传 id（插件按 `id === undefined` 判「全清」）
  assert.deepEqual(fake.calls[7].body, {})
  // 模型开关：关 = enabled:false（插件的 `enabledModels` 只认 `!== false`）
  assert.deepEqual(fake.calls[8].body, { id: "qwen3.5-27b", enabled: false })
})

test("插件报错时抛可读文案，而不是静默返回空", async () => {
  const { service } = await makeService({
    "POST /account/test": { status: 400, body: { ok: false, error: "Cookie 无法换取 token" } },
  })
  await assert.rejects(() => service.retestAccount("a1"), /Cookie 无法换取 token/)
})

test("插件未挂载时明确报错（不静默返回空数组）", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dumate3-"))
  const service = createDumateService({ home })
  assert.equal(service.live, false)
  await assert.rejects(() => service.addAccount({ cookie: "BDUSS=abc" }), /未挂载/)
})

test("addAccount 先做本地校验，避免无谓地打插件的网络请求", async () => {
  const { service, fake } = await makeService()
  await assert.rejects(() => service.addAccount({ cookie: "" }), /Cookie 为空/)
  // 没有 BDUSS 的会话不该发给插件（它会白跑一次 token 交换）
  await assert.rejects(() => service.addAccount({ cookie: "a=1; b=2" }), /没有 BDUSS/)
  assert.equal(fake.calls.length, 0)
})

test("分档窗口：拒绝「临期 >= 短期」与非法数字，并落盘到自己的配置", async () => {
  const { service, home } = await makeService()
  // 相等 / 反序都要拒（「临期」是「短期」的子窗口）
  await assert.rejects(() => service.setWindow({ expiryDays: 5, imminentDays: 5 }), /临期.*小于.*短期/)
  await assert.rejects(() => service.setWindow({ expiryDays: 5, imminentDays: 9 }), /临期.*小于.*短期/)
  // 非法数字必须**明确报错**，不能静默保留旧值（否则「保存成功但读数没变」）
  await assert.rejects(() => service.setWindow({ expiryDays: 15, imminentDays: 0 }), /正整数/)
  await assert.rejects(() => service.setWindow({ expiryDays: -1, imminentDays: 5 }), /正整数/)
  await assert.rejects(() => service.setWindow({ expiryDays: 15, imminentDays: 1.5 }), /正整数/)

  const saved = await service.setWindow({ expiryDays: 30, imminentDays: 7 })
  assert.deepEqual(saved.window, { expiryDays: 30, imminentDays: 7 })
  const onDisk = JSON.parse(await readFile(join(home, "dumate-provider", "dumate-admin.json"), "utf8"))
  assert.deepEqual(onDisk.window, { expiryDays: 30, imminentDays: 7 })
})

/**
 * 渠道总开关：关闭 = 全部模型下架并记快照；打开 = 按快照恢复。
 *
 * ⚠️ 这条守的是一个**很容易做错的方向**：打开时若简单「全部打开」，用户手工关掉
 * 的模型会被一起开回来（上游把这种形态叫 IKJW33）。所以必须按快照恢复。
 */
test("渠道总开关：关闭记快照，打开按快照恢复（手工关掉的仍关着）", async () => {
  // 一个有状态的假插件：真按 models 字典记开关
  const models: Record<string, boolean> = {
    "model-text": true,
    "deepseek-v4-pro": true,
    "qwen3.5-27b": false, // 用户手工关掉的
  }
  const calls: Array<{ path: string; body: any }> = []
  const handler = async (req: any, res: any) => {
    let raw = ""
    for await (const chunk of req) raw += String(chunk)
    const body = raw === "" ? undefined : JSON.parse(raw)
    const path = String(req.url).replace("/api/dumate-provider", "")
    calls.push({ path, body })
    if (path === "/state") {
      res.writeHead(200)
      res.end(
        JSON.stringify({
          ok: true,
          accounts: [{ id: "a1", name: "主号", enabled: true, hasCookie: true }],
          models: Object.entries(models).map(([id, enabled]) => ({ id, label: id, enabled })),
          settings: {},
          summary: {},
        }),
      )
      return
    }
    if (path === "/models") {
      if (body?.all === true) {
        for (const id of Object.keys(models)) models[id] = body.enabled === true
      } else if (typeof body?.id === "string") {
        models[body.id] = body.enabled === true
      }
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true, enabledCount: Object.values(models).filter(Boolean).length }))
      return
    }
    res.writeHead(200)
    res.end(JSON.stringify({ ok: true }))
  }

  const home = await mkdtemp(join(tmpdir(), "c2a-dumate4-"))
  const service = createDumateService({ home, prefixes: new Map([["/api/dumate-provider", handler]]) })

  // 初始：渠道开着，手工关掉的那个模型仍关着
  const before = await service.state()
  assert.equal(before.channelEnabled, true)
  assert.equal(before.models.find((m) => m.id === "qwen3.5-27b")?.enabled, false)

  // 关闭：全部模型下架，账号保留
  const closed = await service.setChannelEnabled({ enabled: false })
  assert.equal(closed.channelEnabled, false)
  assert.equal(closed.models.filter((m) => m.enabled).length, 0, "关闭后不应还有可用模型")
  assert.equal(closed.accounts.length, 1, "关闭渠道不该动账号")
  assert.equal(Object.values(models).filter(Boolean).length, 0)

  // 幂等：再关一次不重复写快照、不报错
  const closedAgain = await service.setChannelEnabled({ enabled: false })
  assert.equal(closedAgain.channelEnabled, false)

  // 打开：恢复快照 —— 原本开着的回来，手工关掉的仍关着
  const opened = await service.setChannelEnabled({ enabled: true })
  assert.equal(opened.channelEnabled, true)
  assert.equal(opened.models.find((m) => m.id === "model-text")?.enabled, true)
  assert.equal(opened.models.find((m) => m.id === "deepseek-v4-pro")?.enabled, true)
  assert.equal(
    opened.models.find((m) => m.id === "qwen3.5-27b")?.enabled,
    false,
    "打开渠道不能把用户手工关掉的模型一起打开（IKJW33）",
  )

  // 落盘：打开后快照清空
  const admin = JSON.parse(await readFile(join(home, "dumate-provider", "dumate-admin.json"), "utf8"))
  assert.equal(admin.closedSnapshot, null)
})

test("渠道总开关拒绝非布尔值", async () => {
  const { service } = await makeService({ "GET /state": { body: { ok: true, accounts: [], models: [] } } })
  await assert.rejects(() => service.setChannelEnabled({ enabled: "yes" }), /布尔/)
})

/** 「测试」按钮已被用户要求删除，后端也不该再暴露那条会烧额度的路由。 */
test("不再提供会消耗额度的 testModel（只有重测）", async () => {
  const { service } = await makeService()
  assert.equal("testModel" in service, false)
})

/**
 * 演示账号：插入 / 补齐 / 移除。
 *
 * ⚠️ 最关键的一条是「**真实账号绝不能被碰到**」—— 演示功能直接写 `state.json`
 * （因为插件的 `account/add` 会先验 Cookie，假账号永远加不进去），
 * 所以删除时必须严格按 `demo-` 前缀过滤。
 */
test("演示账号：只插 demo- 前缀、幂等补齐、移除不碰真实账号", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dumate5-"))
  await mkdir(join(home, "dumate-provider"), { recursive: true })
  const statePath = join(home, "dumate-provider", "state.json")
  const realAccount = { id: "a1", name: "真实账号", cookie: "BDUSS=REAL", enabled: true, priority: 0 }
  const seeded = {
    version: 1,
    settings: {},
    accounts: [realAccount],
    apiAccounts: [],
    models: {},
    history: [],
    runs: [],
    sessionUsage: {},
    sessionUsageOrder: [],
    seenChargeSigs: [],
    createdAt: 1,
    updatedAt: 1,
  }
  await writeFile(statePath, JSON.stringify(seeded), "utf8")

  const service = createDumateService({ home })

  // 插入 2 个
  const added = await service.addDemoAccounts({ count: 2 })
  assert.equal(added.added, 2)
  let disk: any = JSON.parse(await readFile(statePath, "utf8"))
  assert.equal(disk.accounts.length, 3, "应该是 1 个真实 + 2 个演示")
  assert.equal(disk.accounts[0].id, "a1", "真实账号必须还在原位")
  assert.deepEqual(disk.accounts[1].id, "demo-a")
  assert.deepEqual(disk.accounts[2].id, "demo-b")
  // 第一个演示账号启用、第二个停用（让界面能同时看到两种卡片）
  assert.equal(disk.accounts[1].enabled, true)
  assert.equal(disk.accounts[2].enabled, false)
  // priority 排在全部真实账号之后
  assert.ok(disk.accounts[1].priority > 100)
  // 假 Cookie 带 ppfuid ⇒ 凭据名能显示成「百度账号 demo…」
  assert.match(disk.accounts[1].cookie, /ppfuid=demo/)
  // 包要有到期时间，分档才显示得出来
  assert.equal(disk.accounts[1].balance.packages.length, 2)

  // 幂等：再插 2 个不重复
  const again = await service.addDemoAccounts({ count: 2 })
  assert.equal(again.added, 0)
  disk = JSON.parse(await readFile(statePath, "utf8"))
  assert.equal(disk.accounts.length, 3)

  // 补齐到 4
  const more = await service.addDemoAccounts({ count: 4 })
  assert.equal(more.added, 2)
  disk = JSON.parse(await readFile(statePath, "utf8"))
  assert.equal(disk.accounts.length, 5)

  // 移除：真实账号必须完好无损
  const removed = await service.removeDemoAccounts()
  assert.equal(removed.removed, 4)
  disk = JSON.parse(await readFile(statePath, "utf8"))
  assert.equal(disk.accounts.length, 1)
  assert.equal(disk.accounts[0].id, "a1")
  assert.equal(disk.accounts[0].cookie, "BDUSS=REAL", "真实账号的 Cookie 不能被改动")

  // 再移除一次：没有演示账号时是幂等空操作
  const none = await service.removeDemoAccounts()
  assert.equal(none.removed, 0)
})

test("演示账号：count 被夹在 1..5", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dumate6-"))
  await mkdir(join(home, "dumate-provider"), { recursive: true })
  await writeFile(
    join(home, "dumate-provider", "state.json"),
    JSON.stringify({ accounts: [], models: {}, settings: {} }),
    "utf8",
  )
  const service = createDumateService({ home })
  const nine = await service.addDemoAccounts({ count: 99 })
  assert.equal(nine.total, 5, "上限 5")
  const disk: any = JSON.parse(await readFile(join(home, "dumate-provider", "state.json"), "utf8"))
  assert.equal(disk.accounts.filter((a: any) => String(a.id).startsWith("demo-")).length, 5)
})

test("账号排序：按 orderedIds 重写 priority，并校验必须是完整账号列表", async () => {
  const home = await mkdtemp(join(tmpdir(), "c2a-dumate7-"))
  await mkdir(join(home, "dumate-provider"), { recursive: true })
  await writeFile(
    join(home, "dumate-provider", "state.json"),
    JSON.stringify({
      accounts: [
        { id: "a1", name: "主号", cookie: "BDUSS=1", enabled: true, priority: 0 },
        { id: "a2", name: "小号", cookie: "BDUSS=2", enabled: false, priority: 1 },
        { id: "a3", name: "备用", cookie: "BDUSS=3", enabled: true, priority: 2 },
      ],
      models: {},
      settings: {},
    }),
    "utf8",
  )
  // 插件不可用 ⇒ 走只读退化路径，但仍会写盘并回读磁盘
  const service = createDumateService({ home })

  await service.reorderAccounts({ orderedIds: ["a3", "a1", "a2"] })
  const disk: any = JSON.parse(await readFile(join(home, "dumate-provider", "state.json"), "utf8"))
  assert.deepEqual(
    [...disk.accounts].sort((a: any, b: any) => a.priority - b.priority).map((a: any) => a.id),
    ["a3", "a1", "a2"],
    "priority 按新顺序重写",
  )
  // 账号其余字段原样保留（只改 priority 一个键）
  const a1 = disk.accounts.find((a: any) => a.id === "a1")
  assert.equal(a1.name, "主号")
  assert.equal(a1.cookie, "BDUSS=1")
  assert.equal(a1.enabled, true)

  // 少一个账号 ⇒ 明确拒绝，而不是留下一个半截顺序
  await assert.rejects(() => service.reorderAccounts({ orderedIds: ["a1", "a3"] }), /全部账号/)
  // 混进不存在的 id ⇒ 同样拒绝
  await assert.rejects(() => service.reorderAccounts({ orderedIds: ["a1", "a2", "zzz"] }), /全部账号/)
  // 空数组 ⇒ 拒绝
  await assert.rejects(() => service.reorderAccounts({ orderedIds: [] }), /非空/)
})
