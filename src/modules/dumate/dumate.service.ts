/**
 * DuMate（搭子）渠道后端：**只做转发，不重写业务**。
 *
 * ## 为什么是转发
 *
 * 第三方插件 `dsh-dumate-provider` 已把它自己的全部管理能力挂在
 * `/api/dumate-provider` 前缀下（由宿主提供的 `webServer` 服务挂载，见
 * `src/host/host.ts` 的 ⑥.5 段）：
 *
 * | 插件路由 | 前端用在哪 |
 * |---|---|
 * | `GET  /state`            | 账号 + 积分 + 模型 + 冷却 + 用量，一次拉齐 |
 * | `POST /account/add`      | 新建账号（Cookie） |
 * | `POST /account/update`   | 启停 / 改名 |
 * | `POST /account/remove`   | 删除 |
 * | `POST /account/test`     | 卡片「重测」（验 Cookie 还能换 token，不烧对话额度） |
 * | `POST /account/checkin`  | 卡片级签到 |
 * | `POST /checkin/all`      | 页头「一键领取积分」 |
 * | `POST /balance/refresh`  | 页头「刷新积分」 |
 * | `POST /cooldown/clear`   | 卡片「重置」/ 页头「重置所有」 |
 * | `POST /models`           | 模型列表弹窗的逐条开关 |
 * | `POST /settings`         | 签到时间 / 冷却秒数等 |
 *
 * 所以本模块**不复制任何协议**：它把每条管理动作转给插件，再把插件的
 * `GET /state` 折成前端直接能渲染的形状（字段名对齐上游 `AccountCard`：
 * 凭据 / 有效期 / 积分）。
 *
 * ⚠️ 历史教训（别改回去）：第一版在这里**自己**读写 `state.json` 实现增删改，
 * 踩了两处：① 回写时只保留四个键，把插件的 `apiAccounts` / `history` / `runs` /
 * `sessionUsage` / `seenChargeSigs` 与每个账号的 `balance` 快照一起抹掉（数据
 * 丢失且不可恢复）；② 自己维护的视图与插件的定时刷新（签到 60s、余额 30min）
 * 不同源，界面上的积分永远是打开页面那一瞬的快照。现在两者共用插件的状态。
 *
 * ## 为什么没有「测试」按钮
 *
 * 用户 2026-12-07 明确要求删掉。搭子只有「验 Cookie 能否换 token」这一种探活
 * （插件的 `account/test`），它就是卡片上的「重测」。原先那个「测试」要经网关
 * 真打一条消息（会消耗积分），与「重测」语义重叠 —— 留着只会让人多点一次、
 * 多烧一次额度。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** 插件注册的前缀（与插件 `src/constants.js` 的 NS 对应）。 */
const PLUGIN_PREFIX = "/api/dumate-provider"

/**
 * 演示账号的 id 前缀 —— **唯一的隔离依据**。
 *
 * 增删演示账号时只碰 `id.startsWith(DEMO_ID_PREFIX)` 的记录，真实账号
 * （`a1`、`a2`…）一律不动。这是「可以放心直接写 state.json」的前提。
 */
const DEMO_ID_PREFIX = "demo-"

/** 我们自己的附加设置（插件 settings 是白名单，装不下这些键）。 */
const ADMIN_FILE = "dumate-admin.json"

/** 分档窗口的默认值：与上游 `expiryWindowDays` / `imminentWindowDays` 同量级。 */
const DEFAULT_WINDOW = { expiryDays: 15, imminentDays: 5 }

/**
 * 自己的管理配置：分档窗口 + **渠道总开关**。
 *
 * ## 为什么总开关要自己存
 *
 * 上游 `provider.setEnabled` 只认它 `PROVIDER_REGISTRY` 里的渠道，`dumate` 不在
 * 其中 ⇒ 直接回 `未知供应商：dumate`。
 *
 * 而插件的 `POST /models {all:true, enabled:false}` 能一次关掉全部模型 —— 那
 * 正是「关闭渠道」要的效果（`/v1/models` 里一条不剩）。但**打开**方向不能反过来
 * 全开：那会把用户手工关掉的模型一起打开（上游注释里管这叫 IKJW33 那个缺陷）。
 *
 * ⇒ 总开关关闭时：先记住「关之前每个模型的开关状态」，再把全部模型关掉；
 *    打开时：把当初记住的那份状态写回去。用户手工关掉的仍然关着。
 */
interface DumateAdminConfig {
  window: { expiryDays: number; imminentDays: number }
  /** `null` = 渠道开着（默认）。有值时是关闭那一刻的模型开关快照。 */
  closedSnapshot: Record<string, boolean> | null
}

/** 插件 handler 是 node http 风格；这里给它造一对最小的 req/res。 */
type NodeHandler = (req: any, res: any) => Promise<void>

export interface DumateAccountView {
  id: string
  name: string
  enabled: boolean
  /** 「凭据」一行：搭子只有 web Cookie 一种。 */
  credentialRef: string
  /** 「有效期」一行：0 表示未知（Cookie 不返回到期时间）。 */
  expiresAt: number
  /** 能否自动续期（搭子恒为 false —— Cookie 失效只能重录）。 */
  refreshable: boolean
  lastError: string
  /** 「积分」一行：插件自己按 Cookie 查的余额（30 分钟刷新一次）。 */
  credits: {
    remaining: number
    used: number
    granted: number
    /** 资源包明细（分档显示要用 `expireAt` / `active` / `remaining`）。 */
    packages: Array<{ remaining: number; total: number; expireAt: number; active: boolean; name: string }>
    at: number
  } | null
  checkin: { todayDone: boolean; points: number; at: number } | null
  /** 冷却截止时刻（0 = 未冷却）；「重置」按钮清的就是它。 */
  cooldownUntil: number
}

export interface DumateModelView {
  id: string
  name: string
  enabled: boolean
  context: number
  maxOutput: number
  vision: boolean
}

export interface DumateStateView {
  accounts: DumateAccountView[]
  models: DumateModelView[]
  settings: Record<string, unknown>
  summary: Record<string, unknown>
  window: { expiryDays: number; imminentDays: number }
  /** 渠道总开关（关闭 = 全部模型下架，账号与凭据保持原样）。 */
  channelEnabled: boolean
  statePath: string
  /** 插件 API 是否可用（不可用时前端只显示只读数据 + 明确提示）。 */
  live: boolean
}

export interface DumateServiceOptions {
  home: string
  /** 插件注册的前缀表（`path → handler`），由 host 提供。 */
  prefixes?: Map<string, NodeHandler>
  logger?: any
  /** 账号增删改后让宿主重载插件（保持与插件内存状态一致）。 */
  reload?: () => Promise<void>
}

/** 把插件 `GET /state` 折成前端视图。 */
export function foldState(
  state: any,
  window = DEFAULT_WINDOW,
  /** `accountId → 凭据显示名`（由 `credentialNamesFromState()` 从 state.json 的 Cookie 解析）。 */
  credentialNames: Map<string, string> = new Map(),
): Omit<DumateStateView, "statePath" | "live" | "channelEnabled"> {
  const rawAccounts = Array.isArray(state?.accounts) ? state.accounts : []
  const accounts: DumateAccountView[] = rawAccounts.map((account: any) => {
    const balance = account?.balance ?? null
    const checkin = account?.checkin ?? null
    const id = String(account?.id ?? "")
    return {
      id,
      name: String(account?.name ?? id),
      enabled: account?.enabled !== false,
      /**
       * 「凭据」一行的显示名。
       *
       * 用户要求**显示具体名称**而不是「Cookie（BDUSS）」这种类型标签 ——
       * 类型对用户没有操作价值。名称取自 Cookie 里的 `ppfuid`（百度账号的稳定
       * UID），形如「百度账号 deadbeef」。它比昵称可靠：插件拿到的昵称是**打码的**
       * （实测 `*******1512`），而 `ppfuid` 是真实值且跨重新登录不变。
       *
       * 找不到 `ppfuid` 时退回账号名 —— 那至少是用户填过的标识。
       */
      credentialRef: credentialNames.get(id) ?? (String(account?.name ?? "").trim() || id),
      /**
       * 「有效期」= 搭子 **access token** 的到期时刻，不是 Cookie 的。
       *
       * 来源（已核实，`node_modules/dsh-dumate-provider/src/auth.js:122`）：
       * 插件用 Cookie 向 `dumate-svc.baidu.com` 换 token，响应里的
       * `result.expired_at`（ISO 时间串）就是它；拿不到时退回
       * `now + TOKEN_FALLBACK_MS`（50 分钟，`src/constants.js:67`）。
       *
       * ⚠️ 它**会**自动续期（`TOKEN_REFRESH_SKEW_MS` = 10 分钟，到期前自动换新的），
       * 所以 `refreshable` 是 `true`，界面该写「自动续期」而不是「不可续期」。
       * Cookie 本身才是不可续期的那个 —— 两者别混成一行。
       */
      expiresAt: Number.isFinite(account?.tokenExpiresAt) ? account.tokenExpiresAt : 0,
      refreshable: true,
      lastError: String(account?.lastError ?? ""),
      credits:
        balance !== null && typeof balance === "object"
          ? {
              remaining: Number(balance.remaining) || 0,
              used: Number(balance.used) || 0,
              granted: Number(balance.granted) || 0,
              // 逐包明细：前端按分档窗口把「永久 / 长期 / 短期 / 临期」分开显示，
              // 语义与上游 `CreditBalanceRow` 的分桶一致（用户能看到哪些快过期）。
              packages: (Array.isArray(balance.packages) ? balance.packages : []).map((pkg: any) => ({
                remaining: Number(pkg?.remaining) || 0,
                total: Number(pkg?.total) || 0,
                expireAt: Number(pkg?.expireAt) || 0,
                active: pkg?.active !== false,
                name: String(pkg?.name ?? pkg?.packageType ?? "资源包"),
              })),
              at: Number(balance.at) || 0,
            }
          : null,
      checkin:
        checkin !== null && typeof checkin === "object"
          ? {
              todayDone: checkin.ok === true || checkin.todayDone === true,
              points: Number(checkin.points) || 0,
              at: Number(checkin.at) || 0,
            }
          : null,
      cooldownUntil: Number(account?.cooldownUntil) || 0,
    }
  })
  return {
    accounts,
    models: (Array.isArray(state?.models) ? state.models : []).map((model: any) => ({
      id: String(model?.id ?? ""),
      name: String(model?.label ?? model?.name ?? model?.id ?? ""),
      enabled: model?.enabled !== false,
      context: Number(model?.context) || 0,
      maxOutput: Number(model?.maxOutput) || 0,
      vision: model?.vision === true,
    })),
    settings: (state?.settings ?? {}) as Record<string, unknown>,
    summary: (state?.summary ?? {}) as Record<string, unknown>,
    window,
  }
}

/**
 * 从 `state.json` 的账号 Cookie 里解析出「凭据显示名」。
 *
 * ## 为什么用 `ppfuid`
 *
 * 插件给的 `name` 是百度返回的**打码昵称**（实测 `*******1512`），不能当标识。
 * Cookie 里有几个候选：
 *
 * | 键 | 特点 |
 * |---|---|
 * | `BDUSS` / `BDUSS_BFESS` | 会话主体，**秘密**，绝不能显示或截断展示 |
 * | `ppfuid` | 百度账号 UID，稳定、非秘密、可区分不同账号 ✔ |
 * | `BAIDUID_BFESS` | 浏览器级 ID，换设备会变 |
 * | `bce-sessionid` | 会话级，每次登录都可能变 |
 *
 * ⇒ 只取 `ppfuid`，显示成「百度账号 deadbeef」（前 8 位足够区分同屏的少量账号，
 *    又不至于把完整 UID 摊在界面上）。
 *
 * ⚠️ 这个函数**只读** state.json，不经过插件 API（插件不暴露 Cookie 内容，
 * 那是它对的做法）；读不到就返回空 Map，前端回退到账号名。
 */
export function credentialNamesFromState(rawState: any): Map<string, string> {
  const names = new Map<string, string>()
  const accounts = Array.isArray(rawState?.accounts) ? rawState.accounts : []
  for (const account of accounts) {
    const id = String(account?.id ?? "")
    if (id === "") continue
    const cookie = typeof account?.cookie === "string" ? account.cookie : ""
    const match = /(?:^|;\s*)ppfuid=([^;]+)/.exec(cookie)
    if (match !== null && match[1].trim() !== "") {
      names.set(id, `百度账号 ${match[1].trim().slice(0, 8)}`)
      continue
    }
    const fallback = String(account?.name ?? "").trim()
    if (fallback !== "") names.set(id, fallback)
  }
  return names
}

/**
 * 把用户粘进来的各种形状归一成 `a=1; b=2`。
 * 与插件 `src/cookie.js` 的 `normalizeCookie` 同语义（便于前端预校验）。
 */
export function normalizeCookie(raw: unknown): string {
  let text = typeof raw === "string" ? raw.trim() : ""
  if (text === "") return ""
  const header = /cookie:\s*([^\r\n]+)/i.exec(text)
  if (header !== null) text = header[1].trim().replace(/^['"]+|['"]+$/g, "")
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) {
        text = parsed
          .filter((entry) => entry !== null && typeof entry === "object" && typeof entry.name === "string")
          .map((entry) => `${entry.name}=${entry.value ?? ""}`)
          .join("; ")
      }
    } catch {
      /* 不是 JSON 就按原样处理 */
    }
  }
  return text
    .replace(/\s*\r?\n\s*/g, "; ")
    .replace(/;\s*;/g, ";")
    .replace(/^;\s*|\s*;$/g, "")
    .trim()
}

export function createDumateService(options: DumateServiceOptions) {
  const log = options.logger
  const statePath = join(options.home, "dumate-provider", "state.json")
  const adminPath = join(options.home, "dumate-provider", ADMIN_FILE)

  /**
   * 调插件的一条路由。
   *
   * ⚠️ 走**进程内**而不是 HTTP：宿主 Express 只是把插件 handler 转给浏览器，
   * 后端自己再绕回本机端口打一次没有意义（还多一层超时与鉴权）。
   *
   * ⚠️⚠️ **handler 必须每次现取，不能缓存成常量**（实测踩了两小时）。
   *
   * 第一版写的是 `const handler = options.prefixes?.get(PLUGIN_PREFIX)` ——
   * service 创建时求值一次。而 `reloadDumate()` 会 dispose 旧实例、plugin 新实例，
   * 插件把 handler 重新 set 进**同一个 Map**，旧闭包被 delete。
   * 缓存下来的那个 handler 指向**已 dispose 的旧插件实例** —— 它内存里的账号与顺序
   * 永远停在 dispose 那一刻，写盘后 reload 多少轮都读不回来。
   * 症状极具误导性：磁盘上 priority 已经改成对的顺序，`/state` 却一直返回旧顺序，
   * 看起来像「reload 没生效 / 写盘被覆盖」，实际是查询打到幽灵实例上。
   */
  const handlerNow = () => options.prefixes?.get(PLUGIN_PREFIX)
  /** 插件是否可用（退化路径与前端「只读」提示共用同一判据）。 */
  const isLive = () => handlerNow() !== undefined

  async function callPlugin(path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
    const handler = handlerNow()
    if (handler === undefined) throw new Error("搭子插件的管理 API 未挂载（webServer 未提供或插件装载失败）")
    const method = (init.method ?? "GET").toUpperCase()
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body)
    const { Readable } = await import("node:stream")
    // 用真实 Readable 当 req：插件在 'data' / 'end' 上读 body，并且会调 destroy()。
    const request: any = Readable.from(payload === undefined ? [] : [Buffer.from(payload, "utf8")])
    request.url = `${PLUGIN_PREFIX}${path}`
    request.method = method
    request.headers = { host: "127.0.0.1", "content-type": "application/json" }

    return await new Promise((resolve, reject) => {
      let settled = false
      const response: any = {
        headersSent: false,
        statusCode: 200,
        writeHead(code: number) {
          this.statusCode = code
          this.headersSent = true
        },
        setHeader() {},
        end(chunk?: unknown) {
          if (settled) return
          settled = true
          const text = chunk === undefined ? "" : String(chunk)
          let body: any
          try {
            body = text === "" ? undefined : JSON.parse(text)
          } catch {
            body = undefined
          }
          if (this.statusCode >= 400) {
            const message = typeof body?.error === "string" ? body.error : `插件返回 HTTP ${this.statusCode}`
            const error: any = new Error(message)
            error.status = this.statusCode
            reject(error)
          } else {
            resolve(body)
          }
        },
      }
      Promise.resolve(handler(request, response)).catch((error) => {
        if (!settled) {
          settled = true
          reject(error)
        }
      })
    })
  }

  /** 我们的附加配置（分档窗口 + 渠道总开关快照）。 */
  async function readAdmin(): Promise<DumateAdminConfig> {
    try {
      const raw = JSON.parse(await readFile(adminPath, "utf8"))
      const expiryDays = Number(raw?.window?.expiryDays)
      const imminentDays = Number(raw?.window?.imminentDays)
      const snapshot = raw?.closedSnapshot
      const closedSnapshot: Record<string, boolean> | null =
        snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot) ? { ...snapshot } : null
      return {
        window: {
          expiryDays: Number.isFinite(expiryDays) && expiryDays > 0 ? expiryDays : DEFAULT_WINDOW.expiryDays,
          imminentDays: Number.isFinite(imminentDays) && imminentDays > 0 ? imminentDays : DEFAULT_WINDOW.imminentDays,
        },
        closedSnapshot,
      }
    } catch {
      return { window: { ...DEFAULT_WINDOW }, closedSnapshot: null }
    }
  }

  async function writeAdmin(config: DumateAdminConfig): Promise<void> {
    await mkdir(join(options.home, "dumate-provider"), { recursive: true })
    const tmp = `${adminPath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(config), { encoding: "utf8", mode: 0o600 })
    await rename(tmp, adminPath)
  }

  /** 插件不可用时的只读退化（独立测试 / 插件装载失败）：直接读 state.json。 */
  async function readStateFile(): Promise<any> {
    try {
      return JSON.parse(await readFile(statePath, "utf8"))
    } catch {
      return null
    }
  }

  /**
   * 原子写回 state.json。
   *
   * ⚠️ **这是本模块唯一允许写插件状态文件的地方**，且只服务「演示账号」：
   *
   * - 正常增删改一律走插件 API（`/account/add` 等），**不能**绕过去直接写盘
   *   —— 插件在 `apply()` 时把 state 读进内存，文件与内存是两套真相，直接写会
   *   造成「界面变了、插件没变」的静默错位（这是本项目早期踩过的坑，见文件头）。
   * - 演示账号之所以必须直接写：插件的 `POST /account/add` 会**先验 Cookie 换
   *   token，失败就拒绝**（`routes.js` 的 `POST_account_add`）⇒ 假账号永远加不进去。
   *   所以只能先落盘，再 `reload()` 让插件重新读。
   * - 写入范围由调用方严格限制在 `demo-` 前缀（见 {@link DEMO_ID_PREFIX}）。
   */
  async function writeStateFile(raw: any): Promise<void> {
    await mkdir(join(options.home, "dumate-provider"), { recursive: true })
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(raw), { encoding: "utf8", mode: 0o600 })
    await rename(tmp, statePath)
  }

  async function reload(): Promise<void> {
    if (options.reload === undefined) return
    try {
      await options.reload()
    } catch (error) {
      log?.warn?.(`[dumate-admin] 插件重载失败：${String(error)}`)
    }
  }

  /** 完整视图（账号 + 模型 + 设置 + 分档窗口 + 渠道总开关）。 */
  async function state(): Promise<DumateStateView> {
    const admin = await readAdmin()
    const live = isLive()
    const raw = live ? await callPlugin("/state") : await readStateFile()
    /**
     * 凭据显示名要读 **state.json**（插件 API 不暴露 Cookie 内容，这是对的）。
     * 读失败不影响其它字段 —— 前端回退到账号名。
     */
    const credentialNames = credentialNamesFromState(await readStateFile())
    return {
      ...foldState(raw, admin.window, credentialNames),
      channelEnabled: admin.closedSnapshot === null,
      statePath,
      live: live && raw !== null,
    }
  }

  /**
   * 渠道总开关。
   *
   * 关闭：记住每个模型当前的开关 → 全部关掉（插件的 `POST /models {all:true}`）。
   * 打开：把快照写回去（**不能**简单全开，否则用户手工关掉的模型会被一起打开）。
   *
   * 账号与凭据**不动** —— 与上游「关闭供应商 = 停用它的全部账号 + 关掉全部模型」
   * 相比这里刻意更轻：搭子的 Cookie 只能手工重录，停用账号不会让重开更省事，
   * 而模型全关已经足以让网关不再路由到它（这才是「关闭渠道」的实际效果）。
   */
  async function setChannelEnabled(input: { enabled: unknown }) {
    if (typeof input.enabled !== "boolean") throw new Error("enabled 必须是布尔值")
    const admin = await readAdmin()
    const current = foldState(await callPlugin("/state"), admin.window)

    if (!input.enabled) {
      if (admin.closedSnapshot !== null) return await state() // 已经关着，幂等
      // 记快照：只记「开着」的那些，打开时据此恢复（关着的不必记）
      const snapshot: Record<string, boolean> = {}
      for (const model of current.models) snapshot[model.id] = model.enabled
      await writeAdmin({ ...admin, closedSnapshot: snapshot })
      await callPlugin("/models", { method: "POST", body: { all: true, enabled: false } })
      log?.info?.(`[dumate-admin] 渠道已关闭（${current.models.length} 个模型下架，账号保持原样）`)
      return await state()
    }

    if (admin.closedSnapshot === null) return await state() // 已经开着，幂等
    // 恢复：先把全部打开，再按快照关掉当初关着的（两步都走插件的单条/全量端点）
    await callPlugin("/models", { method: "POST", body: { all: true, enabled: true } })
    const restore = Object.entries(admin.closedSnapshot)
      .filter(([, enabled]) => enabled === false)
      .map(([id]) => id)
    for (const id of restore) {
      await callPlugin("/models", { method: "POST", body: { id, enabled: false } })
    }
    await writeAdmin({ ...admin, closedSnapshot: null })
    log?.info?.(`[dumate-admin] 渠道已打开（恢复 ${restore.length} 个模型为关闭状态）`)
    return await state()
  }

  async function addAccount(input: { cookie: unknown; name?: unknown }) {
    const cookie = normalizeCookie(input.cookie)
    if (cookie === "") throw new Error("Cookie 为空：请粘贴浏览器里的 Cookie 请求头")
    if (!/BDUSS=/.test(cookie)) throw new Error("Cookie 里没有 BDUSS —— 这不是已登录 www.dumate.cn 的会话")
    const reply = await callPlugin("/account/add", {
      method: "POST",
      body: { cookie, name: typeof input.name === "string" ? input.name : "" },
    })
    await reload()
    return { account: reply?.account ?? null, reused: false }
  }

  async function updateAccount(id: string, patch: { enabled?: unknown; name?: unknown }) {
    const body: Record<string, unknown> = { id }
    if (typeof patch.enabled === "boolean") body.enabled = patch.enabled
    if (typeof patch.name === "string" && patch.name.trim() !== "") body.name = patch.name.trim()
    const reply = await callPlugin("/account/update", { method: "POST", body })
    await reload()
    return { account: reply?.account ?? null }
  }

  async function removeAccount(id: string) {
    await callPlugin("/account/remove", { method: "POST", body: { id } })
    await reload()
    return { removed: id }
  }

  /** 「重测」：只验 Cookie 还能换 token（插件 `account/test`），不烧对话额度。 */
  async function retestAccount(id: string) {
    return await callPlugin("/account/test", { method: "POST", body: { id } })
  }

  /** 卡片级签到（插件 `account/checkin`）。 */
  async function checkinOne(id: string) {
    const reply = await callPlugin("/account/checkin", { method: "POST", body: { id, force: true } })
    return reply
  }

  /** 页头「一键领取积分」：插件 `checkin/all`（含已停用账号由插件自己跳过）。 */
  async function checkinAll() {
    const reply = await callPlugin("/checkin/all", { method: "POST", body: {} })
    return reply
  }

  /** 页头「刷新积分」：插件回源拉一次余额 + 签到状态。 */
  async function refreshBalance() {
    const reply = await callPlugin("/balance/refresh", { method: "POST", body: {} })
    return reply
  }

  /** 卡片「重置」/ 页头「重置所有」：清冷却（不传 id = 全清）。 */
  async function clearCooldown(id?: string) {
    const reply = await callPlugin("/cooldown/clear", {
      method: "POST",
      body: id === undefined || id === "" ? {} : { id },
    })
    return reply
  }

  /**
   * 模型开关：插件 `POST /models` 只接受**单条**（`{id, enabled}`）或**全部**
   * （`{all: true, enabled}`）。这里把批量请求展开成逐条调用 —— 与插件契约一致，
   * 且 22 条的规模下开销可忽略。
   */
  async function setModels(input: { modelIds: unknown; disabled: unknown }) {
    if (typeof input.disabled !== "boolean") throw new Error("disabled 必须是布尔值")
    const ids = Array.isArray(input.modelIds)
      ? [...new Set(input.modelIds.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : []
    if (ids.length === 0) throw new Error("modelIds 必须是非空字符串数组")
    for (const id of ids) {
      await callPlugin("/models", { method: "POST", body: { id, enabled: !input.disabled } })
    }
    return await state()
  }

  /** 分档窗口（我们自己的设置，插件 settings 是白名单装不下）。 */
  async function setWindow(input: { expiryDays?: unknown; imminentDays?: unknown }) {
    const admin = await readAdmin()
    const current = admin.window
    /**
     * ⚠️ **传了就必须是正整数，不能静默兜底**。
     *
     * 第一版对非法值（0、负数、空串）悄悄保留旧值 —— 用户填 `0` 点保存会得到
     * 「保存成功」但读数没变，而这正是最难自查的一类反馈。前端有 `valid` 拦一道，
     * 但 API 层也必须明确拒绝（脚本 / curl 不经过前端）。
     */
    const pick = (value: unknown, label: string, fallback: number): number => {
      if (value === undefined) return fallback
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error(`${label}必须是正整数（收到 ${String(value)}）`)
      }
      return n
    }
    const next = {
      expiryDays: pick(input.expiryDays, "「短期」天数", current.expiryDays),
      imminentDays: pick(input.imminentDays, "「临期」天数", current.imminentDays),
    }
    if (next.imminentDays >= next.expiryDays) {
      throw new Error("「临期」必须小于「短期」（前者是后者的子窗口）")
    }
    await writeAdmin({ ...admin, window: next })
    return { window: next }
  }

  /** 只读地取桌面端路径，供界面「为何没有导入按钮」的说明（不再提供导入功能）。 */
  function desktopDir(): string {
    const appdata = process.env.APPDATA ?? ""
    return appdata === "" ? "" : join(appdata, "qianfan-desktop-app")
  }

  /**
   * 造一个演示账号。
   *
   * ⚠️ 这些账号的 Cookie 是**假的**，换不到 token —— 插件用到它时会报错并进冷却。
   * 所以：
   * - `priority` 给 900+，排在全部真实账号之后（只有真实账号全都不可用时才会轮到）；
   * - 第 2 个起默认**停用**，让界面同时能看到「已启用 / 已停用」两种卡片；
   * - Cookie 里塞一个 `ppfuid`，好让「凭据」一行显示成「百度账号 demo…」，
   *   与真实账号同形（否则会回退成账号名，看不出是凭据引用）。
   */
  function buildDemoAccount(index: number, now: number) {
    const letter = String.fromCharCode(65 + index) // A、B、C…
    const days = (n: number) => n * 24 * 60 * 60 * 1000
    // 一个短期包（7 天后到期）+ 一个长期包（30 天后），让分档与到期时间都有内容
    const packages = [
      {
        id: `${DEMO_ID_PREFIX}pkg-${index}-short`,
        product: "dumate",
        packageType: "grant_point",
        source: "demo",
        status: "active",
        total: 1000,
        used: 0,
        remaining: 1000,
        startAt: now,
        expireAt: now + days(7),
        active: true,
      },
      {
        id: `${DEMO_ID_PREFIX}pkg-${index}-long`,
        product: "dumate",
        packageType: "grant_point",
        source: "demo",
        status: "active",
        total: 2500,
        used: 0,
        remaining: 2500,
        startAt: now,
        expireAt: now + days(30),
        active: true,
      },
    ]
    return {
      id: `${DEMO_ID_PREFIX}${letter.toLowerCase()}`,
      name: `演示账号 ${letter}`,
      // 假 Cookie：格式合法（有 BDUSS 与 ppfuid），所以能进账号列表；
      // 但换 token 必然失败 —— 这正是「假账号」应有的表现。
      cookie: `BAIDUID_BFESS=DEMO; ppfuid=demo${String(index).padStart(4, "0")}aaaa; BDUSS=DEMO_FAKE_${letter}`,
      enabled: index === 0,
      priority: 900 + index,
      createdAt: now,
      lastError: "",
      lastOkAt: 0,
      tokenExpiresAt: 0,
      checkin: { date: "", ok: false, points: 0, at: 0 },
      balance: {
        remaining: 3500,
        used: 0,
        granted: 3500,
        isSubscribed: false,
        packages,
        external: [],
        nextExpiryAt: now + days(7),
        throttled: false,
        throttleReason: "",
        at: now,
      },
    }
  }

  /**
   * 写盘 + 重载插件，并**回读确认插件真的读到了**。
   *
   * ## 为什么不能只写盘 + reload 一次（真实踩坑）
   *
   * 实测：写入 3 个账号后 `reload()`，磁盘上是 3 个，但插件 `/state` 仍是 1 个；
   * 紧接着任何一次插件的 `store.update()`（比如签到 tick，60s 一次）会用**它内存
   * 里的旧 state** 把磁盘覆盖回去 —— 演示账号/新顺序凭空消失，且看不出谁干的。
   *
   * 根因（`dsh-dumate-provider/src/store.js:219`）：`update()` 是
   * `this.queue = this.queue.then(async () => { …; await writeJsonAtomic(file, state) })`
   * —— 写盘排进 Promise 队列，而 `dispose()` **不会**取消已在队列里的任务。
   * 它们在新实例 `store.load()` 之后落地，用旧内存覆盖文件。
   *
   * ## 对策（三层，缺一层都会静默失败）
   *
   * 1. **reload 之后立刻再写一次盘**：新实例 `load()` 读的是我们写的内容，
   *    但旧实例队列的尾巴可能在新实例 load **之后**才落地。所以顺序必须是
   *    `写 → reload → 稍等 → 再写 → reload`，最后一轮写完不再给队列抢跑的机会。
   * 2. **每轮之间等 150~400ms**：让在途的 `writeJsonAtomic` 先排空。
   * 3. **校验读插件 `/state`**（内存），不是读磁盘 —— 用户看到的就是插件内存，
   *    磁盘对不对无关。
   *
   * 最后一轮仍不一致就明确报错，不静默留一个半死的状态。
   */
  async function writeAndReload(raw: any, expect: (accounts: any[]) => boolean): Promise<void> {
    const maxAttempts = 6
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      /**
       * ⚠️ **每轮先等一拍再写**（实测必要，第一版紧贴着写、3 轮全被覆盖）。
       *
       * 递增等待：越后面的轮次越可能撞上慢的写盘任务，给它更长的排空窗口。
       */
      await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 0 : 120 * attempt))
      raw.updatedAt = Date.now()
      await writeStateFile(raw)
      await reload()
      /**
       * ⚠️ **reload 之后立刻再写一次**（承重）。
       *
       * 旧实例队列的尾巴是在新实例 `load()` 之后才落地的 —— 它会用旧内存把文件
       * 覆盖回我们写入**之前**的内容。此时新实例内存里已经是对的，所以只需把磁盘
       * 再修一次，喂给下一次 reload 即可。少了这一行，`/state` 的校验会永远看到
       * 旧内容（实测连 6 轮不过）。
       */
      await new Promise((resolve) => setTimeout(resolve, 80))
      await writeStateFile(raw)
      // 插件不可用时没有 /state 可回读，直接算成功（退化路径）。
      if (!isLive()) return
      const probe = await callPlugin("/state").catch(() => null)
      const accounts = Array.isArray(probe?.accounts) ? probe.accounts : []
      if (expect(accounts)) return
      log?.warn?.(`[dumate-admin] 第 ${attempt}/${maxAttempts} 次重载后插件仍未读到预期账号，重试`)
    }
    throw new Error("演示账号写入后插件始终没能读到（可能被插件的写盘队列覆盖），请稍后重试或重启服务")
  }

  /**
   * 插入 / 补齐演示账号，用于在多账号布局下验证排序、序号与分档显示。
   *
   * @param count 想要几个（1–5）。已有则只补差额，不重复插入。
   */
  async function addDemoAccounts(input: { count?: unknown }) {
    const rawCount = Number(input.count)
    const count = Number.isFinite(rawCount) ? Math.min(5, Math.max(1, Math.round(rawCount))) : 2
    const raw = await readStateFile()
    if (raw === null || !Array.isArray(raw.accounts)) {
      throw new Error("读不到 state.json 或格式异常，无法插入演示账号")
    }
    const now = Date.now()
    const existing = raw.accounts.filter((account: any) => String(account?.id ?? "").startsWith(DEMO_ID_PREFIX))
    const missing = count - existing.length
    if (missing <= 0) {
      /**
       * 已经够了 —— 但**仍要确保插件读到了**。
       *
       * 实测踩过：磁盘上有 2 个演示账号、插件内存里 0 个（上一次 reload 被插件
       * 自己的写盘队列覆盖）。此时若直接 `return state()`，界面还是只有 1 个账号，
       * 而接口回 `added:0` 看起来一切正常 —— 最难查的那类「静默不一致」。
       */
      await writeAndReload(
        raw,
        (accounts) => accounts.filter((a) => String(a?.id ?? "").startsWith(DEMO_ID_PREFIX)).length >= existing.length,
      )
      return { added: 0, total: existing.length, ...(await state()) }
    }
    const start = existing.length
    for (let i = 0; i < missing; i++) raw.accounts.push(buildDemoAccount(start + i, now))
    await writeAndReload(
      raw,
      (accounts) => accounts.filter((a) => String(a?.id ?? "").startsWith(DEMO_ID_PREFIX)).length >= count,
    )
    log?.info?.(`[dumate-admin] 已插入 ${missing} 个演示账号（id 前缀 ${DEMO_ID_PREFIX}）`)
    return { added: missing, total: count, ...(await state()) }
  }

  /**
   * 重排账号优先级（卡片拖动排序的落点）。
   *
   * ## 为什么直接写 state.json 而不是调插件
   *
   * 插件**没有** `account.reorder` 这类端点 —— 它只在 `store.accounts()` 里
   * `sort((a, b) => a.priority - b.priority)`，`POST /account/update` 也只认
   * `name` / `enabled` 两个字段。也就是说「顺序」这件事插件只读不写，客户端的
   * 拖拽在它那里无处落地。
   *
   * ⇒ 和其他直接写盘的动作一样，走 {@link writeAndReload}：写 priority → reload →
   *   回读 `/state` 校验顺序真的生效。**不是** `removed` 那种范围受限的写，
   *   而是只改 `priority` 一个字段（其余键原样保留，包括 balance / checkin 快照）。
   *
   * @param orderedIds 完整账号列表的期望顺序（少一个都会被拒绝，避免"拖一半"把
   *   某个账号的 priority 挤出可见范围）
   */
  async function reorderAccounts(input: { orderedIds: unknown }) {
    const orderedIds = Array.isArray(input.orderedIds)
      ? input.orderedIds.filter((id): id is string => typeof id === "string" && id !== "")
      : []
    if (orderedIds.length === 0) throw new Error("orderedIds 必须是非空字符串数组")

    const raw = await readStateFile()
    if (raw === null || !Array.isArray(raw.accounts)) throw new Error("读不到 state.json 或格式异常")

    const byId = new Map<string, any>(raw.accounts.map((account: any) => [String(account?.id ?? ""), account]))
    if (orderedIds.length !== raw.accounts.length || orderedIds.some((id) => !byId.has(id))) {
      throw new Error("orderedIds 必须恰好包含当前全部账号（拖动期间账号列表变了），请刷新后重试")
    }

    for (const [index, id] of orderedIds.entries()) {
      const account = byId.get(id)
      if (account !== undefined) account.priority = index
    }
    raw.accounts = orderedIds.map((id) => byId.get(id))

    await writeAndReload(raw, (accounts) => {
      if (accounts.length !== orderedIds.length) return false
      const sorted = [...accounts].sort((a: any, b: any) => (Number(a?.priority) || 0) - (Number(b?.priority) || 0))
      return sorted.every((account: any, index: number) => String(account?.id ?? "") === orderedIds[index])
    })
    log?.info?.(`[dumate-admin] 账号顺序已更新：${orderedIds.join(" > ")}`)
    return await state()
  }

  /** 移除**全部**演示账号；真实账号一个不动。 */
  async function removeDemoAccounts() {
    const raw = await readStateFile()
    if (raw === null || !Array.isArray(raw.accounts)) throw new Error("读不到 state.json 或格式异常")
    const before = raw.accounts.length
    const kept = raw.accounts.filter((account: any) => !String(account?.id ?? "").startsWith(DEMO_ID_PREFIX))
    const removed = before - kept.length
    /**
     * ⚠️ **磁盘上没有演示账号 ≠ 插件内存里没有**（实测踩坑）。
     *
     * 上一次删除可能已经把磁盘写干净、却被插件队列里的旧内存回写覆盖过一轮；
     * 也可能磁盘已经干净而插件仍留着旧列表。两种情况下若这里直接
     * `return state()`，`state()` 走的是插件 `/state`（内存）⇒ 界面显示演示账号还在，
     * 用户再点一次「清除」得到 `removed: 0`，看起来像「删不掉」。
     *
     * ⇒ 无论本次删掉几个，都用 {@link writeAndReload} 把磁盘与插件内存对齐一次。
     */
    if (removed > 0) raw.accounts = kept
    await writeAndReload(raw, (accounts) => accounts.every((a) => !String(a?.id ?? "").startsWith(DEMO_ID_PREFIX)))
    if (removed > 0) log?.info?.(`[dumate-admin] 已移除 ${removed} 个演示账号`)
    return { removed, ...(await state()) }
  }

  return {
    state,
    addAccount,
    updateAccount,
    removeAccount,
    retestAccount,
    checkinOne,
    checkinAll,
    refreshBalance,
    clearCooldown,
    setModels,
    setWindow,
    setChannelEnabled,
    reorderAccounts,
    addDemoAccounts,
    removeDemoAccounts,
    desktopDir,
    statePath,
    /** 插件 API 是否可用（前端据此显示「实时」/「只读」）。 */
    get live() {
      return isLive()
    },
  }
}

export type DumateService = ReturnType<typeof createDumateService>
