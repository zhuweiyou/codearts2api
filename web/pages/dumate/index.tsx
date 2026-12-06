/**
 * DuMate 渠道账号面板。
 *
 * ## 这个文件的原则：**照抄上游，不发明**
 *
 * 上游 `dsh-providers-hub` 的「账号管理」面板有一套打磨过的结构与样式。本文件
 * 逐元素复刻它（类名、DOM 顺序、按钮位置、`title` / `aria-label` 约定），因此
 * 上游注入的全局 CSS 直接生效，上游改样式时这里自动跟随。
 *
 * ```
 * section.dim-jh-accountSection
 *   div.dim-jh-panelHead
 *     div.dim-jh-panelTitleRow > h2.dim-jh-panelTitle
 *     div.dim-jh-probeNotice[data-tone]        ← 错误 / 结果提示
 *     p.dim-jh-orderHint                       ← 排序提示（多账号时）
 *     div.dim-jh-headerActions                 ← 一键领取积分 / 重测所有 / 重置所有 /
 *                                                 分档窗口 / 模型 / 新建账号 / 刷新积分
 *   div.dim-jh-accountList
 *     div.dim-jh-accountCard
 *       div.dim-jh-accountTop                  ← 序号 · 状态点 · 名称 · 状态徽章
 *       dl.dim-jh-accountMeta
 *         div.dim-jh-metaRow                   ← 凭据
 *         div.dim-jh-metaRow                   ← 有效期
 *         div.dim-jh-metaRow.dim-jh-metaRow--actions
 *                                              ← 积分 + 按钮组（同一行，**无分隔线**）
 *       div.dim-jh-rateLimits                  ← 最近错误 / 冷却
 * ```
 *
 * ## 几个「为什么不」都写在对应位置
 *
 * - **为什么不放「从桌面端导入」**：用户明确不要。Cookie 失效后靠重新粘贴。
 * - **为什么按钮挂在积分行里**：上游 `CreditBalanceRow` 收 `actions` 时就是这样
 *   （`.dim-jh-metaRow--actions` 内的 `.dim-jh-accountActions` 把 `border-top`
 *   清零）⇒ 卡片底部不会多出一条横线。这正是用户要求的「不要那条横线」。
 * - **为什么「测试」与「重测」是两个按钮**：语义不同。「测试」经网关真打一条
 *   消息（端到端）；「重测」只验 Cookie 还能换 token（插件 `account/test`，
 *   不烧对话额度）。上游同样把两者分开（`onTest` 与 `onRetest` 两个能力位）。
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  addAccount,
  checkinAll,
  clearCooldown,
  getState,
  refreshBalance,
  removeAccount,
  reorderAccounts,
  retestAccount,
  setChannelEnabled,
  setModels,
  setWindow,
  updateAccount,
  type DumateAccount,
  type DumateModel,
  type DumateState,
} from "../../api/dumate"

const DAY_MS = 24 * 60 * 60 * 1000

/** 与上游 `formatTime` 同语义：未来给相对读数，过去给「已过期」。 */
function formatTime(ts: number): string | null {
  if (!ts || ts <= 0) return null
  const now = Date.now()
  if (ts < now) return "已过期"
  const diff = ts - now
  if (diff < 36e5) return `${Math.round(diff / 6e4)} 分钟后`
  if (diff < 864e5) return `${Math.round(diff / 36e5)} 小时后`
  const d = new Date(ts)
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return d.toLocaleString("zh-CN", {
    ...(sameYear ? {} : { year: "numeric" as const }),
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
}

/**
 * **绝对**时间（`2026-12-13 20:21`）。
 *
 * ⚠️ 与 `formatTime` 的区别是刻意的：`formatTime` 给「N 小时后」这类相对读数，
 * 适合「token 还有多久过期」；而积分档位的到期时间要给**具体日期** ——
 * 「7 天后到期」每次打开页面都在变，用户没法据此安排什么时候把额度用掉。
 */
function formatAbsolute(ts: number): string {
  if (!ts || ts <= 0) return "未知"
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 千分位 + 最多两位小数（与上游 `formatUnits` 同观感）。 */
function formatPoints(value: number): string {
  if (!Number.isFinite(value)) return "0"
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })
}

/**
 * 按到期时间把有效资源包分成四档 —— 与上游 `splitCreditsByExpiry` 同语义。
 *
 * 只保留搭子用得到的部分：上游还要处理「跨单位」「专属池」「独立池」等概念，
 * 搭子的额度只有一种（积分），故简化成四档 + 合计。
 *
 * 每档额外给出**最早到期时刻**（`*ExpiryAt`），用于 tooltip 里的「到期时间」读数
 * —— 只说「短期 5,000」用户无法判断什么时候会作废，必须带上具体日期。
 */
function splitByExpiry(
  packages: Array<{ remaining: number; expireAt: number; active: boolean }>,
  expiryDays: number,
  imminentDays: number,
  now: number,
) {
  const windowMs = expiryDays * DAY_MS
  const imminentMs = imminentDays * DAY_MS
  let permanent = 0
  let longTerm = 0
  let shortTerm = 0
  let imminent = 0
  let imminentExpiryAt = 0
  let shortTermExpiryAt = 0
  let longTermExpiryAt = 0
  const earlier = (current: number, next: number) => (current === 0 || next < current ? next : current)
  for (const pkg of packages) {
    if (pkg.active !== true) continue
    const remaining = Number(pkg.remaining)
    if (!Number.isFinite(remaining) || remaining <= 0) continue
    const end = pkg.expireAt > 0 ? pkg.expireAt : 0
    if (end === 0) {
      permanent += remaining
      continue
    }
    if (end <= now) continue
    const left = end - now
    if (left >= windowMs) {
      longTerm += remaining
      longTermExpiryAt = earlier(longTermExpiryAt, end)
    } else if (left >= imminentMs) {
      shortTerm += remaining
      shortTermExpiryAt = earlier(shortTermExpiryAt, end)
    } else {
      imminent += remaining
      imminentExpiryAt = earlier(imminentExpiryAt, end)
    }
  }
  return { permanent, longTerm, shortTerm, imminent, imminentExpiryAt, shortTermExpiryAt, longTermExpiryAt }
}

/** 上游同款描边图标（尺寸 / stroke / aria 约定与 jet-hub.js 的按钮图标一致）。 */
function Icon({ paths, circle }: { paths: string[]; circle?: { cx: number; cy: number; r: number } }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {circle ? <circle cx={circle.cx} cy={circle.cy} r={circle.r} /> : null}
      {paths.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  )
}

/** user-plus：与上游「新建账号」图标按钮同一形状。 */
const USER_PLUS = {
  paths: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M19 8v6", "M22 11h-6"],
  circle: { cx: 9, cy: 7, r: 4 },
}
/** 垃圾桶：与上游「删除」图标按钮同一形状。 */
const TRASH = {
  paths: [
    "M3 6h18",
    "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2",
    "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6",
    "M10 11v6",
    "M14 11v6",
  ],
}
/** 环形箭头：与上游「刷新积分」图标按钮同一形状。 */
const REFRESH = { paths: ["M21 12a9 9 0 1 1-3.2-6.9", "M21 3v5h-5"] }
/** 列表：与上游「模型」按钮同一形状。 */
const LIST = { paths: ["M9 6h11", "M9 12h11", "M9 18h11", "M4.5 6h.01", "M4.5 12h.01", "M4.5 18h.01"] }
/** 滑块：与上游「分档窗口」按钮同一形状。 */
const SLIDERS = {
  paths: ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3", "M1 14h6", "M9 8h6", "M17 16h6"],
}

export default function DumatePage({ active = true }: { active?: boolean }) {
  const [state, setState] = useState<DumateState | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState("")
  const [adding, setAdding] = useState(false)
  const [cookie, setCookie] = useState("")
  const [name, setName] = useState("")
  const [showModels, setShowModels] = useState(false)
  const [showWindow, setShowWindow] = useState(false)

  const load = useCallback(async () => {
    setError("")
    try {
      setState(await getState())
    } catch (cause: any) {
      setError(cause?.message ?? String(cause))
    }
  }, [])

  useEffect(() => {
    if (active) void load()
  }, [active, load])

  async function run(label: string, task: () => Promise<string>): Promise<void> {
    setBusy(label)
    setError("")
    setNotice("")
    try {
      setNotice(await task())
      await load()
    } catch (cause: any) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy("")
    }
  }

  const accounts = state?.accounts ?? []
  const windowDays = state?.window ?? { expiryDays: 15, imminentDays: 5 }
  const live = state?.live !== false
  const channelEnabled = state?.channelEnabled !== false

  /**
   * 拖动排序状态。
   *
   * - `draggingId`：正在被拖的账号；`null` = 没有拖拽进行中。
   * - `dropTargetId` + `dropPosition`：落点卡片，以及插在它**之前**还是**之后**
   *   （由指针落在卡片上半 / 下半决定，与上游 `dropPositionFromPointer` 同判据）。
   *
   * 三态齐了才画插入线：只有 `draggingId` 和 `dropTargetId` 都存在、且不是同一张卡时
   * 才会出现视觉提示 —— 否则拖到自己身上会闪出一条没有意义的线。
   */
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [dropPosition, setDropPosition] = useState<"before" | "after">("before")
  /**
   * ⚠️ **拖拽源必须放 ref，不能只靠 state**（实测踩过）。
   *
   * `onDragStart` / `onDragOver` / `onDrop` 是**同步连续派发**的三个事件，中间没有
   * 重渲染的机会。而 `dragPropsFor()` 每次渲染生成一批新闭包，里面捕获的是**渲染时**
   * 的 `draggingId` —— `drop` 处理器手里的那个值恒为 `null`（拖起那一刻的初始值）。
   * 症状就是：`drop` 被 preventDefault（说明处理器跑了），但 `sourceId === null`
   * 直接 return，顺序纹丝不动。
   *
   * ⇒ 拖拽源写 ref（同步可见），state 只用于驱动视觉（淡出 / 插入线）。
   */
  const draggingIdRef = useRef<string | null>(null)
  /**
   * ⚠️ 落点前缀（before/after）同理必须放 ref：`dragover` 算出它、`drop` 立刻要用，
   * 中间没有重渲染 ⇒ state 里的值在 `drop` 闭包里还是初始的 `"before"`，
   * 拖到卡片下半部会被当成上半部处理（顺序差一位，最难看出来的一种错）。
   */
  const dropPositionRef = useRef<"before" | "after">("before")
  /** 拖动期间列表变了（比如定时刷新回来）就作废本次拖动，避免提交一个过期顺序。 */
  const dragIdsRef = useRef<string[]>([])

  function dropPositionFromPointer(clientY: number, rect: DOMRect | undefined): "before" | "after" {
    if (rect === undefined) return "before"
    // 中线以下 = 插到该卡片之后；上半 = 之前。`offsetHeight` 为 0（未布局）时按 before。
    return clientY > rect.top + rect.height / 2 ? "after" : "before"
  }

  /** 把源 id 从列表里摘出来，插到目标的前 / 后，得到新的完整顺序。 */
  function orderAfterDrop(ids: string[], sourceId: string, targetId: string, position: "before" | "after") {
    const from = ids.indexOf(sourceId)
    const to = ids.indexOf(targetId)
    if (from === -1 || to === -1 || from === to) return null
    const next = [...ids]
    next.splice(from, 1)
    const targetIndex = next.indexOf(targetId)
    next.splice(position === "after" ? targetIndex + 1 : targetIndex, 0, sourceId)
    return next
  }

  async function commitOrder(orderedIds: string[]) {
    await run("reorder", async () => {
      const next = await reorderAccounts(orderedIds)
      const first = next.accounts[0]
      return first === undefined ? "顺序已保存" : `顺序已保存：${first.name} 现在排第 1（优先被选号）`
    })
  }

  function dragPropsFor(account: DumateAccount, index: number) {
    const enabled = accounts.length > 1 && busy === ""
    return {
      enabled,
      isDragging: draggingId === account.id,
      isDropTarget: dropTargetId === account.id && draggingId !== null && draggingId !== account.id,
      dropPosition,
      order: index,
      onDragStart: (event: React.DragEvent<HTMLDivElement>) => {
        // 记住拖起那一刻的完整顺序：提交时若对不上（期间有账号增删），后端会拒绝。
        dragIdsRef.current = accounts.map((item) => item.id)
        draggingIdRef.current = account.id
        setDraggingId(account.id)
        setDropTargetId(null)
        try {
          event.dataTransfer.setData("text/plain", account.id)
        } catch {
          /* 某些环境禁止写 dataTransfer，拖拽本身仍可用（我们用 ref 记状态） */
        }
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
      },
      onDragEnd: () => {
        draggingIdRef.current = null
        setDraggingId(null)
        setDropTargetId(null)
      },
      onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
        const sourceId = draggingIdRef.current
        if (sourceId === null || sourceId === account.id) return
        // 必须 preventDefault，否则浏览器不认这是合法落点，drop 永远不触发。
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move"
        if (dropTargetId !== account.id) setDropTargetId(account.id)
        const rect = event.currentTarget.getBoundingClientRect()
        const next = dropPositionFromPointer(event.clientY, rect)
        dropPositionRef.current = next
        if (next !== dropPosition) setDropPosition(next)
      },
      onDrop: (event: React.DragEvent<HTMLDivElement>) => {
        event.preventDefault()
        const sourceId = draggingIdRef.current
        const position = dropPositionRef.current
        draggingIdRef.current = null
        setDraggingId(null)
        setDropTargetId(null)
        if (sourceId === null || sourceId === account.id) return
        const snapshot = dragIdsRef.current
        const current = accounts.map((item) => item.id)
        if (snapshot.length !== current.length || snapshot.some((id, i) => id !== current[i])) {
          setError("账号列表在拖动期间发生了变化，本次顺序未保存，请重试")
          return
        }
        const next = orderAfterDrop(current, sourceId, account.id, position)
        if (next !== null) void commitOrder(next)
      },
    }
  }

  return (
    <section className="dim-jh-accountSection" aria-labelledby="c2a-dm-title">
      <div className="dim-jh-panelHead">
        <div className="dim-jh-panelTitleRow">
          <h2 className="dim-jh-panelTitle" id="c2a-dm-title">
            DuMate 账号管理
          </h2>
          {/* 渠道总开关：位置与形态逐字对齐上游 `providerSwitch`（标题行最右侧）。
              关闭 = 全部模型下架；打开 = 按快照恢复（用户手工关掉的仍关着）。 */}
          <button
            type="button"
            className="dim-jh-providerSwitch"
            role="switch"
            aria-checked={channelEnabled ? "true" : "false"}
            aria-label={`DuMate：${channelEnabled ? "已启用" : "已关闭"}`}
            aria-disabled={busy !== "" || state === null || !live ? "true" : "false"}
            title={
              state === null
                ? "正在读取渠道状态…"
                : !live
                  ? "插件管理 API 未挂载，无法切换渠道开关"
                  : `点击${channelEnabled ? "关闭" : "打开"}「DuMate」（关闭 = 把它的全部模型下架，账号与 Cookie 保持原样；再打开时按关闭前的状态恢复，你手工关掉的模型仍保持关闭）`
            }
            onClick={() => {
              if (busy !== "" || state === null || !live) return
              void run("channel", async () => {
                const next = await setChannelEnabled(!channelEnabled)
                return next.channelEnabled
                  ? `DuMate 已打开（${next.models.filter((model) => model.enabled).length} 个模型可用）`
                  : "DuMate 已关闭（全部模型已下架，账号与 Cookie 保持原样）"
              })
            }}
          >
            <span className="dim-jh-providerSwitchThumb" />
          </button>
        </div>

        {error ? (
          <div className="dim-jh-probeNotice" data-tone="error" role="alert">
            <div>{error}</div>
            <div className="dim-jh-loginLinkRow">
              <button type="button" className="dim-jh-btn" onClick={() => void load()} disabled={busy !== ""}>
                重新读取
              </button>
            </div>
          </div>
        ) : null}
        {notice ? (
          <div className="dim-jh-probeNotice" data-tone="ok" role="status">
            {notice}
          </div>
        ) : null}
        {state !== null && !live ? (
          <div className="dim-jh-probeNotice" data-tone="warn" role="status">
            插件的管理 API 未挂载：当前是只读视图，签到 / 模型开关 / 冷却重置不可用。
          </div>
        ) : null}

        {accounts.length > 1 ? (
          <p className="dim-jh-orderHint" title="序号 = 自动选号优先级（插件按 priority 依次取号）；停用的账号会被跳过">
            序号即自动选号优先级 · 停用账号不参与调度
          </p>
        ) : null}

        {/* 按钮组顺序与上游 panelHead 一致：能力类 → 分档 → 模型 → 新建 → 刷新 */}
        <div className="dim-jh-headerActions">
          <button
            type="button"
            className="dim-jh-btn"
            title="领取全部 DuMate 账号（含已停用）的每日签到积分。插件按账号串行领取，每个账号的上游接口幂等。"
            disabled={busy !== "" || accounts.length === 0 || !live}
            onClick={() =>
              void run("claim", async () => {
                const result = await checkinAll()
                const list = Array.isArray(result?.results) ? result.results : []
                const ok = list.filter((item) => item.ok).length
                const gained = list.reduce((sum, item) => sum + (Number(item.points) || 0), 0)
                return `一键领取：${ok}/${list.length} 个账号成功${gained > 0 ? `，共 +${formatPoints(gained)} 积分` : ""}`
              })
            }
          >
            {busy === "claim" ? "领取中…" : "一键领取积分"}
          </button>
          <button
            type="button"
            className="dim-jh-btn"
            title="重测所有：逐个账号验证 Cookie 还能换到 token（不发送对话请求，不烧积分）"
            disabled={busy !== "" || accounts.length === 0}
            onClick={() =>
              void run("retestAll", async () => {
                const list = accounts.filter((account) => account.enabled)
                let ok = 0
                const failures: string[] = []
                for (const account of list) {
                  try {
                    const result = await retestAccount(account.id)
                    if (result.ok) ok += 1
                    else failures.push(`${account.name}：${result.error || "失败"}`)
                  } catch (cause: any) {
                    failures.push(`${account.name}：${cause?.message ?? cause}`)
                  }
                }
                return failures.length === 0
                  ? `重测完成：${ok}/${list.length} 个账号可用`
                  : `重测完成：${ok}/${list.length} 个可用；失败 —— ${failures.join("；")}`
              })
            }
          >
            {busy === "retestAll" ? "重测中…" : "重测所有"}
          </button>
          <button
            type="button"
            className="dim-jh-btn"
            title="重置所有：清空全部账号的限流冷却（搭子的限流是账号级 429 冷却，默认 60 秒）"
            disabled={busy !== "" || accounts.length === 0 || !live}
            onClick={() =>
              void run("resetAll", async () => {
                const result = await clearCooldown()
                return `已重置 ${Number(result?.cleared) || 0} 个账号的冷却`
              })
            }
          >
            重置所有
          </button>
          <button
            type="button"
            className="dim-jh-btn dim-jh-iconTextBtn"
            title={`设置积分分档窗口（距到期多少天算「临期」/「短期」）。当前 ${windowDays.imminentDays} / ${windowDays.expiryDays} 天，保存后立即生效。`}
            aria-label="分档窗口"
            onClick={() => setShowWindow(true)}
          >
            <Icon paths={SLIDERS.paths} />
            分档窗口
          </button>
          <button
            type="button"
            className="dim-jh-btn dim-jh-iconTextBtn"
            title="模型列表：逐条开关本渠道的模型（关闭后不再出现于 /v1/models 与对话框的选择器）"
            aria-label="模型列表"
            onClick={() => setShowModels(true)}
          >
            <Icon paths={LIST.paths} />
            模型
          </button>
          <button
            type="button"
            className="dim-jh-btn dim-jh-iconBtn"
            data-kind="primary"
            title="新建账号：粘贴已登录 www.dumate.cn 的浏览器 Cookie（须含 BDUSS）加入账号池。"
            aria-label={busy === "add" ? "正在导入账号" : "新建账号"}
            disabled={busy !== "" || !live}
            onClick={() => setAdding(true)}
          >
            <Icon paths={USER_PLUS.paths} circle={USER_PLUS.circle} />
          </button>
          <button
            type="button"
            className="dim-jh-btn dim-jh-iconBtn"
            data-loading={busy === "refresh" ? "true" : undefined}
            title={busy === "refresh" ? "正在回源刷新余额…" : "刷新积分：回源拉取全部账号的余额与签到状态"}
            aria-label={busy === "refresh" ? "正在刷新积分" : "刷新积分"}
            disabled={busy !== "" || !live}
            onClick={() =>
              void run("refresh", async () => {
                await refreshBalance()
                return "积分已刷新"
              })
            }
          >
            <Icon paths={REFRESH.paths} />
          </button>
        </div>
      </div>

      {state === null ? (
        <div className="dim-jh-empty">正在读取账号列表…</div>
      ) : accounts.length === 0 ? (
        <div className="dim-jh-empty">
          <p>尚未配置账号</p>
          <p>点击「+ 新建账号」粘贴 www.dumate.cn 的 Cookie（须含 BDUSS）。</p>
        </div>
      ) : (
        <div className="dim-jh-accountList">
          {accounts.map((account, index) => (
            <AccountCard
              key={account.id}
              account={account}
              index={index}
              total={accounts.length}
              drag={dragPropsFor(account, index)}
              windowDays={windowDays}
              busy={busy}
              live={live}
              run={run}
            />
          ))}
        </div>
      )}

      {adding ? (
        <AddAccountModal
          busy={busy}
          cookie={cookie}
          name={name}
          setCookie={setCookie}
          setName={setName}
          onCancel={() => setAdding(false)}
          onSubmit={() =>
            void run("add", async () => {
              await addAccount(cookie, name)
              setAdding(false)
              setCookie("")
              setName("")
              return "账号已添加（已用该 Cookie 换取 token 验证）"
            })
          }
        />
      ) : null}

      {showModels && state ? (
        <ModelsModal models={state.models} onClose={() => setShowModels(false)} onDone={() => void load()} />
      ) : null}

      {showWindow ? (
        <WindowModal
          current={windowDays}
          onCancel={() => setShowWindow(false)}
          onSubmit={(expiryDays, imminentDays) =>
            void run("window", async () => {
              await setWindow(expiryDays, imminentDays)
              setShowWindow(false)
              return `分档窗口已更新：临期 ${imminentDays} 天 / 短期 ${expiryDays} 天`
            })
          }
        />
      ) : null}
    </section>
  )
}

/**
 * 账号卡片：结构逐项对齐上游 `AccountCard`。
 *
 * 与上游的差别只有两处，都是「上游概念不适用于搭子」：
 * - 没有「领取新手任务」按钮（搭子没有引导任务）；
 * - 没有「代理 / 令牌 / 会话」这类按渠道能力位渲染的按钮。
 */
function AccountCard({
  account,
  index,
  total,
  drag,
  windowDays,
  busy,
  live,
  run,
}: {
  account: DumateAccount
  index: number
  total: number
  /** 拖动排序：由父级统一持有拖拽状态（源卡片在哪、落点插在前还是后）。 */
  drag: {
    enabled: boolean
    isDragging: boolean
    isDropTarget: boolean
    dropPosition: "before" | "after"
    onDragStart: (event: React.DragEvent<HTMLDivElement>) => void
    onDragEnd: () => void
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => void
    onDrop: (event: React.DragEvent<HTMLDivElement>) => void
  }
  windowDays: { expiryDays: number; imminentDays: number }
  busy: string
  live: boolean
  run: (label: string, task: () => Promise<string>) => Promise<void>
}) {
  const expiresAt = formatTime(account.expiresAt)
  const expired = account.expiresAt > 0 && account.expiresAt <= Date.now()
  const cooling = account.cooldownUntil > 0 && account.cooldownUntil > Date.now()
  const credits = account.credits
  const now = Date.now()
  const split = credits ? splitByExpiry(credits.packages, windowDays.expiryDays, windowDays.imminentDays, now) : null
  const mainText = credits ? formatPoints(credits.remaining) : "—"
  const activePackages = credits ? credits.packages.filter((pkg) => pkg.active).length : 0

  const toggle = () =>
    void run("toggle:" + account.id, async () => {
      await updateAccount(account.id, { enabled: !account.enabled })
      return account.enabled ? `已停用 ${account.name}` : `已启用 ${account.name}`
    })

  /** 积分行的附注：四档分桶 + 各档最早到期时间（与上游 `expiryParts` 同一视觉语言）。 */
  const poolParts: Array<{ key: string; tone: string; text: string; title: string }> = []
  if (split) {
    if (split.imminent > 0)
      poolParts.push({
        key: "imminent",
        tone: "warn",
        text: `临期 ${formatPoints(split.imminent)}`,
        title: `临期 ${formatPoints(split.imminent)} 积分：距到期不足 ${windowDays.imminentDays} 天，会优先消耗${split.imminentExpiryAt > 0 ? `\n最早到期：${formatAbsolute(split.imminentExpiryAt)}` : ""}`,
      })
    if (split.shortTerm > 0)
      poolParts.push({
        key: "short",
        tone: "warn",
        text: `短期 ${formatPoints(split.shortTerm)}`,
        title: `短期 ${formatPoints(split.shortTerm)} 积分：距到期 ${windowDays.imminentDays}~${windowDays.expiryDays} 天${split.shortTermExpiryAt > 0 ? `\n最早到期：${formatAbsolute(split.shortTermExpiryAt)}` : ""}`,
      })
    if (split.longTerm > 0)
      poolParts.push({
        key: "long",
        tone: "ok",
        text: `长期 ${formatPoints(split.longTerm)}`,
        title: `长期 ${formatPoints(split.longTerm)} 积分：距到期 ${windowDays.expiryDays} 天以上${split.longTermExpiryAt > 0 ? `\n最早到期：${formatAbsolute(split.longTermExpiryAt)}` : ""}`,
      })
    if (split.permanent > 0)
      poolParts.push({
        key: "permanent",
        tone: "ok",
        text: `永久 ${formatPoints(split.permanent)}`,
        title: `永久 ${formatPoints(split.permanent)} 积分：服务端未给到期时间，不会作废`,
      })
  }

  const actionsNode = (
    <div className="dim-jh-accountActions">
      {/* ⚠️ 这里**没有**「测试」按钮（用户 2026-12-07 明确要求删掉）：
          搭子只有「验 Cookie 能否换 token」这一种探活，就是下面的「重测」。
          原先那个「测试」要经网关真打一条消息（会消耗额度），与「重测」语义重叠，
          留着只会让人多点一次、多烧一次积分。 */}
      <button
        type="button"
        className="dim-jh-btn"
        title="对本账号每个「限额重置」标记的模型真实发送一条最小消息：正常返回则清除该标记，仍被限流则保留。会消耗少量模型额度。"
        disabled={busy !== "" || !live}
        onClick={() =>
          void run("retest:" + account.id, async () => {
            const result = await retestAccount(account.id)
            return result.ok
              ? `重测通过${result.expiresAt ? `（token 有效期至 ${formatTime(result.expiresAt) ?? "未知"}）` : ""}`
              : `重测失败：${result.error || "Cookie 已失效"}`
          })
        }
      >
        {busy === "retest:" + account.id ? "重测中…" : "重测"}
      </button>
      <button
        type="button"
        className="dim-jh-btn"
        title="直接清除本账号的全部「限额重置」标记，不发送任何请求。适用于你已确认额度恢复、只想清掉显示的情况。"
        disabled={busy !== "" || !live}
        onClick={() =>
          void run("reset:" + account.id, async () => {
            await clearCooldown(account.id)
            return cooling ? `已解除 ${account.name} 的冷却` : `${account.name} 未处于冷却，已确认`
          })
        }
      >
        {busy === "reset:" + account.id ? "重置中…" : "重置"}
      </button>
      <button
        type="button"
        className="dim-jh-btn dim-jh-iconBtn"
        data-kind="danger"
        title="删除该账号（不可逆：关联的 Cookie 凭据也将被清除）"
        aria-label="删除该账号"
        disabled={busy !== ""}
        onClick={() => {
          if (!window.confirm(`删除账号「${account.name}」？Cookie 会一并移除。`)) return
          void run("del:" + account.id, async () => {
            await removeAccount(account.id)
            return `已删除 ${account.name}`
          })
        }}
      >
        <Icon paths={TRASH.paths} />
      </button>
    </div>
  )

  const creditTooltip = [
    credits
      ? `剩余 ${formatPoints(credits.remaining)} 积分（已用 ${formatPoints(credits.used)} / 共 ${formatPoints(credits.granted)}）`
      : "尚未查到余额",
    credits && credits.packages.length > 0 ? `共 ${credits.packages.length} 个资源包，${activePackages} 个有效` : null,
    // 逐档带**到期时间**：只说「短期 5,000」用户没法判断什么时候作废。
    ...poolParts.map((part) => part.title),
    `分档窗口：临期 < ${windowDays.imminentDays} 天 / 短期 < ${windowDays.expiryDays} 天（可在页头「分档窗口」调整）`,
  ]
    .filter(Boolean)
    .join("\n")

  return (
    <div
      className="dim-jh-accountCard"
      data-enabled={account.enabled}
      // 拖拽排序：整卡可拖（抓着柄拖最顺手，但按住卡片任意处也能拖），
      // 源卡片淡出、落点画插入线 —— 与上游 AccountCard 同一套 data-* 视觉语言。
      draggable={drag.enabled || undefined}
      data-dragging={drag.isDragging ? "true" : undefined}
      data-dropBefore={drag.isDropTarget && drag.dropPosition === "before" ? "true" : undefined}
      data-dropAfter={drag.isDropTarget && drag.dropPosition === "after" ? "true" : undefined}
      onDragStart={drag.enabled ? drag.onDragStart : undefined}
      onDragEnd={drag.enabled ? drag.onDragEnd : undefined}
      onDragOver={drag.enabled ? drag.onDragOver : undefined}
      onDrop={drag.enabled ? drag.onDrop : undefined}
    >
      <div className="dim-jh-accountTop">
        {/* 拖动排序柄 + 序号：只在多账户时显示（单账户无排序意义，与上游同款门禁） */}
        {total > 1 ? (
          <>
            <span className="dim-jh-dragHandle" title="拖动以调整顺序（顺序即自动选号优先级）" aria-hidden="true">
              ⠿
            </span>
            <span className="dim-jh-accountOrder" title="自动选号优先级">
              {index + 1}
            </span>
          </>
        ) : null}
        <span
          className="dim-jh-accountStatus"
          data-on={account.enabled ? "true" : "false"}
          title={account.enabled ? "已启用" : "已停用"}
          aria-hidden="true"
        />
        <span className="dim-jh-accountName" title={account.name}>
          {account.name}
        </span>
        <span
          className="dim-jh-accountTag"
          data-tone={account.enabled ? "on" : "off"}
          data-clickable="true"
          role="button"
          tabIndex={0}
          title={`当前${account.enabled ? "已启用" : "已停用"}，点击${account.enabled ? "停用" : "启用"}该账号`}
          onClick={toggle}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return
            event.preventDefault()
            toggle()
          }}
        >
          {account.enabled ? "已启用" : "已停用"}
        </span>
        {cooling ? (
          <span className="dim-jh-accountTag" data-tone="warn" title="该账号刚被上游 429 限流，冷却期内不参与选号">
            冷却中
          </span>
        ) : null}
        {account.checkin?.todayDone ? (
          <span
            className="dim-jh-accountTag"
            data-tone="on"
            title={`今日已签到${account.checkin.points > 0 ? ` · +${formatPoints(account.checkin.points)} 积分` : ""}`}
          >
            已签到
          </span>
        ) : null}
      </div>

      <dl className="dim-jh-accountMeta">
        <div className="dim-jh-metaRow">
          <dt>凭据</dt>
          {/* 显示**具体凭据名**（如百度昵称），不再写「Cookie（BDUSS）」这种类型标签
              —— 类型信息对用户没有操作价值，他要知道的是「这是谁的号」。
              按用户要求**不加 title**。 */}
          <dd>
            <code>{account.credentialRef}</code>
          </dd>
        </div>
        <div className="dim-jh-metaRow">
          <dt>有效期</dt>
          {/* 这里的有效期是**access token** 的到期时刻（插件 `auth.js:122` 从
              `result.expired_at` 解析；拿不到时退回 now + 50 分钟）。它**会自动续期**
              （到期前 10 分钟换新），所以写「自动续期」。
              Cookie 才是不可续期的那个，但它没有到期字段可显示。 */}
          <dd data-tone={expired ? "warn" : undefined}>
            {expiresAt ?? "未知"} · {account.refreshable ? "自动续期" : "不可续期"}
          </dd>
        </div>

        {/* 积分 + 按钮组同行：`.dim-jh-metaRow--actions` 会把内部
            `.dim-jh-accountActions` 的 border-top 清零，故卡片底部**没有横线**。 */}
        <div className="dim-jh-metaRow dim-jh-metaRow--actions">
          <dt>积分</dt>
          <dd className="dim-jh-creditValue" title={creditTooltip}>
            <strong className="dim-jh-creditTotal">{mainText}</strong>
            {poolParts.length > 0 ? (
              <span className="dim-jh-creditPools">
                {poolParts.map((part, i) => (
                  <span key={part.key}>
                    {i > 0 ? <span className="dim-jh-creditPoolSep"> · </span> : null}
                    <span className="dim-jh-creditPoolPart" data-tone={part.tone}>
                      {part.text}
                    </span>
                  </span>
                ))}
              </span>
            ) : null}
            {credits && credits.packages.length > 1 ? (
              <span className="dim-jh-creditPackages">
                {activePackages}/{credits.packages.length} 个资源包有效
              </span>
            ) : null}
          </dd>
          {actionsNode}
        </div>
      </dl>

      {account.lastError ? (
        <div className="dim-jh-policyBlocked" role="alert">
          <span className="dim-jh-policyBlockedLabel">最近错误</span>
          <span className="dim-jh-policyBlockedMsg" title={account.lastError}>
            {account.lastError}
          </span>
          <span className="dim-jh-policyBlockedHint">
            这类错误通常意味着 Cookie 已失效。点卡片上的「重测」确认；失效就删掉账号重新粘贴 Cookie。
          </span>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 新建账号弹窗：外壳逐字复用上游 cookie 弹窗的类名
 * （`dim-jh-modalOverlay` / `dim-jh-modal` / `modalHead` / `modalBody` /
 * `modalActions` + `.dim-jh-input`），圆角与按钮排布与其它渠道一致。
 */
function AddAccountModal({
  busy,
  cookie,
  name,
  setCookie,
  setName,
  onCancel,
  onSubmit,
}: {
  busy: string
  cookie: string
  name: string
  setCookie: (v: string) => void
  setName: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  const ready = cookie.trim() !== "" && busy === ""
  return (
    <div
      className="dim-jh-modalOverlay"
      onClick={(event) => {
        if (event.target === event.currentTarget && busy === "") onCancel()
      }}
    >
      <div
        className="dim-jh-modal"
        role="dialog"
        aria-modal="true"
        aria-label="粘贴 Cookie 登录 DuMate"
        style={{ maxWidth: 480 }}
      >
        <div className="dim-jh-modalHead">
          <div className="dim-jh-modalTitle">粘贴 Cookie 登录 DuMate</div>
        </div>
        <div className="dim-jh-modalBody" style={{ textAlign: "left" }}>
          <p className="dim-jh-modalHint">DuMate 只支持 Cookie 登录，按下面三步拿 Cookie：</p>
          <ol className="dim-jh-modalHint" style={{ paddingLeft: 18, margin: "6px 0 0" }}>
            <li>
              在电脑浏览器打开 <b>www.dumate.cn</b> 并完成登录。
            </li>
            <li>
              按 F12 → 「网络 / Network」→ 刷新页面 → 点任意一条 dumate.cn 请求，在「请求标头」里找到 Cookie
              整段复制（必须含 <code>BDUSS</code>）。
            </li>
            <li>把复制内容粘贴到下面，点「导入账号」。</li>
          </ol>
          <input
            className="dim-jh-input"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="名称（可选），例如 主号"
            autoComplete="off"
            style={{ marginTop: 10 }}
          />
          <textarea
            className="dim-jh-input"
            value={cookie}
            onChange={(event) => setCookie(event.target.value)}
            rows={5}
            placeholder="BDUSS=...; bce-user-info=...; ...（也可直接粘贴以 Cookie: 开头的整段）"
            spellCheck={false}
            style={{
              width: "100%",
              boxSizing: "border-box",
              marginTop: 8,
              fontFamily: "monospace",
              fontSize: 12,
              resize: "vertical",
            }}
          />
        </div>
        <div className="dim-jh-modalActions">
          <button
            type="button"
            className="dim-jh-btn"
            data-kind="primary"
            disabled={!ready}
            onClick={() => {
              if (ready) onSubmit()
            }}
          >
            {busy === "add" ? "导入中…" : "导入账号"}
          </button>
          <button type="button" className="dim-jh-btn" disabled={busy !== ""} onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 模型列表弹窗：逐行开关，类名对齐上游 `ModelListPanel` + `ModelToggle`。
 *
 * ⚠️ `data-desc` 恒为 `"false"`：它表示「这一行有没有第二行说明」，上游据此决定
 * `.dim-jh-modelInfo` 是否 `flex-wrap`。曾按「有没有视觉能力」传 true/false ⇒
 * 非视觉那几行不换行、把弹窗的 min-content 撑破（`.dim-jh-modal` 是 flex 子项，
 * `min-width:auto`）⇒ 弹窗变宽并偏左、模型 id 被裁切。上下文额度改放 `title`。
 */
function ModelsModal({ models, onClose, onDone }: { models: DumateModel[]; onClose: () => void; onDone: () => void }) {
  const [items, setItems] = useState<DumateModel[]>(models)
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<"all" | "enabled" | "disabled">("all")
  const [busyId, setBusyId] = useState("")

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [onClose])

  const needle = query.trim().toLowerCase()
  const filtered = items.filter((model) => {
    if (filter === "enabled" && !model.enabled) return false
    if (filter === "disabled" && model.enabled) return false
    if (needle === "") return true
    return model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle)
  })
  const disabledCount = items.filter((model) => !model.enabled).length

  const toggle = async (model: DumateModel) => {
    if (busyId !== "") return
    setBusyId(model.id)
    setError("")
    try {
      const next = await setModels([model.id], model.enabled)
      setItems(next.models)
      onDone()
    } catch (cause: any) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusyId("")
    }
  }

  return (
    <div
      className="dim-jh-modalOverlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="dim-jh-modal" role="dialog" aria-modal="true" aria-label="DuMate 模型列表">
        <div className="dim-jh-modalHead">
          <div className="dim-jh-modalTitle">
            <strong>模型列表</strong>
            <span className="dim-jh-modalSubtitle">DuMate</span>
            <span className="dim-jh-modelPanelCount">
              {filtered.length} / {items.length} 个模型{disabledCount > 0 ? `，已关闭 ${disabledCount} 个` : ""}
            </span>
          </div>
          <div className="dim-jh-modelPanelActions">
            <button type="button" className="dim-jh-btn" data-kind="primary" onClick={onClose}>
              完成
            </button>
          </div>
        </div>
        <p className="dim-jh-modalHint">
          关闭开关后该模型不再出现在 <code>/v1/models</code> 与对话框的模型选择里；全部模型共用同一个 Cookie 额度池。
        </p>

        <div className="dim-jh-modelFilterBar">
          <input
            type="search"
            className="dim-jh-input dim-jh-modelSearch"
            placeholder="搜索模型名或 id…"
            value={query}
            aria-label="搜索模型"
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="dim-jh-modelStatusFilter" role="group" aria-label="按状态筛选">
            {(
              [
                ["all", "全部"],
                ["enabled", "已打开"],
                ["disabled", "已关闭"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="dim-jh-btn"
                data-active={filter === value ? "true" : "false"}
                aria-pressed={filter === value ? "true" : "false"}
                onClick={() => setFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {error ? (
          <div className="dim-jh-probeNotice" data-tone="error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="dim-jh-modalBody">
          {filtered.length === 0 ? (
            <div className="dim-jh-empty">没有符合当前筛选条件的模型。</div>
          ) : (
            filtered.map((model) => (
              <label
                key={model.id}
                className="dim-jh-modelRow"
                data-disabled={model.enabled ? "false" : "true"}
                title={
                  model.vision
                    ? `${model.name}（接受图片输入 · 上下文 ${Math.round(model.context / 1000)}K）`
                    : `${model.name}（上下文 ${Math.round(model.context / 1000)}K · 输出 ${Math.round(model.maxOutput / 1000)}K）`
                }
              >
                <span className="dim-jh-providerIcon dumate">
                  <svg width={15} height={15} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
                    <path
                      d="M18 21.5A4.5 4.5 0 0 1 22.5 17h19A4.5 4.5 0 0 1 46 21.5v13a4.5 4.5 0 0 1-4.5 4.5H31.6l-7.9 6.1c-.9.7-2.2.1-2.2-1.1V39h-.5A4.5 4.5 0 0 1 18 34.5z"
                      fill="currentColor"
                    />
                  </svg>
                </span>
                <span className="dim-jh-modelInfo" data-desc="false">
                  <strong className="dim-jh-modelName">{model.name}</strong>
                  <code className="dim-jh-modelId">{model.id}</code>
                </span>
                <input
                  type="checkbox"
                  className="dim-jh-switch"
                  role="switch"
                  checked={model.enabled}
                  disabled={busyId !== ""}
                  aria-label={`${model.name} 是否在模型选择中显示`}
                  onChange={() => void toggle(model)}
                />
              </label>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

/** 分档窗口弹窗：两个数字（临期 / 短期），与上游同名按钮的语义一致。 */
function WindowModal({
  current,
  onCancel,
  onSubmit,
}: {
  current: { expiryDays: number; imminentDays: number }
  onCancel: () => void
  onSubmit: (expiryDays: number, imminentDays: number) => void
}) {
  const [expiryDays, setExpiry] = useState(String(current.expiryDays))
  const [imminentDays, setImminent] = useState(String(current.imminentDays))
  const expiry = Number(expiryDays)
  const imminent = Number(imminentDays)
  const valid = Number.isFinite(expiry) && expiry > 0 && Number.isFinite(imminent) && imminent > 0 && imminent < expiry

  return (
    <div
      className="dim-jh-modalOverlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <div className="dim-jh-modal" role="dialog" aria-modal="true" aria-label="积分分档窗口" style={{ maxWidth: 420 }}>
        <div className="dim-jh-modalHead">
          <div className="dim-jh-modalTitle">积分分档窗口</div>
        </div>
        <div className="dim-jh-modalBody" style={{ textAlign: "left" }}>
          <p className="dim-jh-modalHint">
            账号卡片上的积分按「距到期还有多久」分四档：临期（优先消耗）· 短期 · 长期 · 永久（服务端没给到期时间）。
          </p>
          <label className="dim-jh-modalHint" style={{ display: "block", marginTop: 10 }}>
            「临期」阈值（天）
            <input
              className="dim-jh-input"
              type="number"
              min={1}
              value={imminentDays}
              onChange={(event) => setImminent(event.target.value)}
              style={{ marginTop: 4 }}
            />
          </label>
          <label className="dim-jh-modalHint" style={{ display: "block", marginTop: 8 }}>
            「短期」阈值（天）
            <input
              className="dim-jh-input"
              type="number"
              min={1}
              value={expiryDays}
              onChange={(event) => setExpiry(event.target.value)}
              style={{ marginTop: 4 }}
            />
          </label>
          {!valid ? (
            <p className="dim-jh-modalHint" style={{ color: "#d48806" }}>
              「临期」必须小于「短期」，且都是正整数。
            </p>
          ) : null}
        </div>
        <div className="dim-jh-modalActions">
          <button
            type="button"
            className="dim-jh-btn"
            data-kind="primary"
            disabled={!valid}
            onClick={() => {
              if (valid) onSubmit(expiry, imminent)
            }}
          >
            保存
          </button>
          <button type="button" className="dim-jh-btn" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
