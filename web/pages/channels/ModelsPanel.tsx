/**
 * 模型面板 —— 纯 React 组件（样式用 CSS Modules：models.module.css），注入上游「渠道管理」右侧 `.dim-jh-panel`。
 * 上游页为第三方 React bundle，无法直接嵌入其组件树，故用 createPortal 挂进 `.dim-jh-panel` 的宿主 div。
 */
import clsx from "clsx"
import { useEffect, useRef, useState } from "react"

import styles from "./ModelsPanel.module.less"

const API = "/admin/models/api"

interface Provider {
  id: string
  label: string
}

function pad(n: number): string {
  return n < 10 ? "0" + n : String(n)
}
function fmtReset(ts: any): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return ""
  const d = new Date(ts)
  const now = new Date()
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes())
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate())
    return hm
  return d.getMonth() + 1 + "/" + d.getDate() + " " + hm
}
function stateText(m: any): string {
  if (m.state === "dead") return "已下架"
  if (m.state === "off") return "已关闭"
  if (m.state === "unavailable") return "无参与渠道"
  if (m.state === "limited") return "全部限流"
  if (m.restriction === "catalog-failed") return m.state === "partial" ? "部分目录读取失败" : "目录读取失败"
  if (m.state === "restricted") {
    if (m.restriction === "quota") return "额度耗尽"
    if (m.restriction === "membership") return "会员专享"
    return "暂不可用"
  }
  if (m.state === "partial") return m.restriction ? "部分受限" : "部分限流"
  return "可用"
}
/**
 * 上游表达「需要会员 / 订阅」的写法。
 *
 * `model.list` 只透出 `name` 与 `description`（不透出 `accessible` /
 * `subscriptionPriority`），因此只能按上游自己拼进名字或说明里的文案识别：
 * - LobsterAI 在模型名后拼 `· 需订阅`，并在 `description` 里带整句限制原因
 *   （如「该模型仅限有效订阅用户使用」）；
 * - AgnesCode 的 `description` 为「需要 Pro / Ultra 订阅；免费档请求会被上游 403」；
 * - 其它渠道若也下发同类文案（会员专享 / 升级解锁等），一并识别。
 *
 * 不能直接用宽泛关键词：`无需订阅`、`非会员可原价使用`、`升级客户端解锁新功能`
 * 都会造成误标。因此先排除否定/营销语义，再只匹配明确的限制模板。
 */
const MEMBER_NEGATIVE_RE =
  /无需|不需|不需要|非会员|折扣|优惠|原价|\d+(?:\.\d+)?\s*折|does\s+not\s+require|no\s+subscription|not\s+require/i
const MEMBER_HINT_PATTERNS: RegExp[] = [
  /(?:^|·)\s*需(?:订阅|会员)(?:\s*·|$)/,
  /会员(?:专享|专用|限定)/,
  /订阅(?:专享|专用)/,
  /该模型仅限(?:有效)?(?:会员|订阅)(?:用户)?使用/,
  /仅限[^。；\n]{0,24}(?:会员|订阅)(?:用户)?(?:使用|可用)?/,
  /需要[^。；\n]{0,24}(?:会员|订阅)/,
  /members?\s*only/i,
  /requires?\s+(?:a\s+)?(?:paid\s+)?subscription/i,
]
const PLAN_UPGRADE_RE = /(?:Lite|Pro\+?|Ultra|Express)/i
const UPGRADE_UNLOCK_RE = /升级[^。；\n]{0,10}解锁/
/** 会员 / 订阅专用模型的原因文案；`null` = 未识别为会员专用。 */
function memberHintOf(m: any): string | null {
  if (m.restriction === "membership") return m.description || "该模型需要会员或订阅权限"
  if (m.restriction) return null
  const description = typeof m?.description === "string" ? m.description : ""
  for (const line of description.split(/\r?\n/)) {
    const text = line.trim()
    if (!text || MEMBER_NEGATIVE_RE.test(text)) continue
    if (MEMBER_HINT_PATTERNS.some((re) => re.test(text))) return text
    if (PLAN_UPGRADE_RE.test(text) && UPGRADE_UNLOCK_RE.test(text)) return text
  }
  const name = typeof m?.name === "string" ? m.name : ""
  if (!MEMBER_NEGATIVE_RE.test(name) && MEMBER_HINT_PATTERNS.some((re) => re.test(name))) {
    return "该模型需要开通会员 / 订阅后才能使用"
  }
  return null
}
function currentProvider(): Provider | null {
  const btn = document.querySelector('.dim-jh-providerRow[data-provider] button.dim-jh-provider[aria-selected="true"]')
  if (!btn) return null
  const row = btn.closest(".dim-jh-providerRow[data-provider]")
  if (!row) return null
  const id = row.getAttribute("data-provider")
  if (!id) return null
  const label = btn.querySelector(".dim-jh-providerLabel strong")
  return { id, label: label && label.textContent ? label.textContent : id }
}
async function request<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(API + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error((data && (data as any).error) || "HTTP " + r.status)
  return data as T
}
const getOverview = (id: string, signal: AbortSignal, force: boolean) =>
  request("/" + encodeURIComponent(id) + (force ? "/refresh" : ""), force ? { method: "POST", signal } : { signal })
const toggleModel = (provider: string, modelId: string, disabled: boolean) =>
  request("/" + encodeURIComponent(provider) + "/models/" + encodeURIComponent(modelId), {
    method: "PATCH",
    body: JSON.stringify({ disabled }),
  })
function visibleModels(data: any, q: string, filter: string): any[] {
  const query = q.trim().toLowerCase()
  return (data.models || []).filter((m: any) => {
    if (query.length > 0) {
      const hay = (String(m.id || "") + " " + String(m.name || "") + " " + String(m.description || "")).toLowerCase()
      if (hay.indexOf(query) < 0) return false
    }
    if (filter === "usable") return m.state === "ok" || m.state === "partial"
    if (filter === "unavailable") return m.state === "unavailable"
    if (filter === "restricted") return m.state === "restricted" || (m.state === "partial" && !!m.restriction)
    if (filter === "limited") return m.state === "limited" || (m.state === "partial" && !m.restriction)
    if (filter === "member") return memberHintOf(m) !== null
    if (filter === "off") return m.state === "off" || m.state === "dead"
    return true
  })
}

export function ModelsPanel({ active = true }: { active?: boolean }) {
  const [provider, setProvider] = useState<Provider | null>(() => currentProvider())
  const [data, setData] = useState<any>(null)
  const [open, setOpen] = useState(true)
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState("all")
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [err, setErr] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [notice, setNotice] = useState("")
  const manual = useRef<AbortController | null>(null)
  const providerIdRef = useRef<string>("")
  const loadController = useRef<AbortController | null>(null)
  const activeRef = useRef(active)
  providerIdRef.current = provider ? provider.id : ""
  activeRef.current = active
  const memberCount = data ? (data.models || []).filter((m: any) => memberHintOf(m) !== null).length : 0
  const counts = (data && data.counts) || {
    total: 0,
    usable: 0,
    partial: 0,
    limited: 0,
    unavailable: 0,
    off: 0,
    dead: 0,
  }
  const partialLimited = counts.partialLimited ?? counts.partial
  const restrictedCount = (counts.restricted ?? 0) + (counts.partialRestricted ?? 0)
  const unavailableCount = typeof counts.unavailable === "number" ? counts.unavailable : 0

  useEffect(() => {
    const sync = () => {
      const p = currentProvider()
      setProvider((prev) => {
        if (!p) return prev
        if (prev && prev.id === p.id && prev.label === p.label) return prev
        return p
      })
    }
    const obs = new MutationObserver(sync)
    obs.observe(document.body, { attributes: true, attributeFilter: ["aria-selected"], subtree: true, childList: true })
    sync()
    return () => obs.disconnect()
  }, [])

  const load = async (id: string, force = false) => {
    if (!activeRef.current || providerIdRef.current !== id || manual.current) return
    loadController.current?.abort()
    const controller = new AbortController()
    loadController.current = controller
    if (force) {
      manual.current = controller
      setRefreshing(true)
      setErr(null)
      setNotice("")
    }
    try {
      const res = await getOverview(id, controller.signal, force)
      if (controller.signal.aborted || providerIdRef.current !== id) return
      setData(res)
      setErr(null)
      let nextNotice = ""
      if (force) {
        if (res.refreshMode === "degraded") {
          nextNotice = "刷新未拿到完整目录（上游失败或仅返回兜底目录），已保留上次结果。"
        } else if (!res.refreshMode || res.refreshMode === "list") {
          nextNotice = "已重新读取列表，当前渠道或网关版本不支持强制刷新目录。"
        }
      }
      setNotice(nextNotice)
    } catch (e: any) {
      if (!controller.signal.aborted && providerIdRef.current === id) {
        setNotice("")
        setErr((force ? "刷新失败，" : "") + String(e?.message ?? e))
      }
    } finally {
      if (manual.current === controller) {
        manual.current = null
        setRefreshing(false)
      }
    }
  }

  useEffect(() => {
    loadController.current?.abort()
    manual.current = null
    setRefreshing(false)
    setNotice("")
    setErr(null)
    if (!provider || !active) return
    setData(null)
    setQ("")
    setFilter("all")
    load(provider.id)
    return () => loadController.current?.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider?.id, active])

  useEffect(() => {
    if (!provider || !active) return
    const id = provider.id
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load(id)
    }, 30000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider?.id, active])

  useEffect(() => {
    if (
      (filter === "restricted" && !restrictedCount) ||
      (filter === "member" && memberCount === 0) ||
      (filter === "unavailable" && unavailableCount === 0)
    ) {
      setFilter("all")
    }
  }, [filter, memberCount, unavailableCount, restrictedCount])

  if (!provider) return null

  const isAggregate = data?.isAggregate === true || provider.id === "aggregate" || provider.id === "jet-hub-auto"
  const rows = data ? visibleModels(data, q, filter) : []

  const onToggle = async (m: any) => {
    const id = provider.id
    const key = id + "\u0000" + m.id
    if (busy[key]) return
    const nextDisabled = !m.disabled
    setBusy((b) => ({ ...b, [key]: true }))
    try {
      await toggleModel(id, m.id, nextDisabled)
      await load(id)
    } catch (e: any) {
      if (activeRef.current && providerIdRef.current === id) setErr(String(e?.message ?? e))
    } finally {
      setBusy((b) => {
        const n = { ...b }
        delete n[key]
        return n
      })
    }
  }

  const tabs: { id: string; label: string; n: number }[] = [
    { id: "usable", label: "可用", n: counts.usable },
    ...(unavailableCount > 0 ? [{ id: "unavailable", label: "无参与渠道", n: unavailableCount }] : []),
    ...(restrictedCount ? [{ id: "restricted", label: "受限", n: restrictedCount }] : []),
    { id: "limited", label: "限流", n: counts.limited + partialLimited },
    ...(memberCount > 0 ? [{ id: "member", label: "会员专享", n: memberCount }] : []),
    { id: "off", label: "已关闭", n: counts.off + counts.dead },
    { id: "all", label: "全部", n: counts.total },
  ]

  return (
    <section className={styles.section} data-c2a-section={provider.id}>
      <div className={styles.head}>
        <h3 className={styles.title}>{isAggregate ? `${provider.label} 模型开关` : `${provider.label} 可用模型`}</h3>
        <span className={styles.sub}>
          {counts.usable}/{counts.total} 个可用
        </span>
        <div className={styles.tools}>
          <input
            type="text"
            placeholder="筛选模型…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className={styles.tab}
              aria-pressed={filter === t.id ? "true" : "false"}
              onClick={() => setFilter(t.id)}
            >
              {t.label} <span className={styles.t}>{t.n}</span>
            </button>
          ))}
          <button
            type="button"
            className={styles.icon}
            title="刷新"
            aria-label="刷新"
            aria-busy={refreshing}
            disabled={refreshing || Object.keys(busy).length > 0}
            onClick={() => load(provider.id, true)}
          >
            {refreshing ? "…" : "↻"}
          </button>
          <button
            type="button"
            className={styles.icon}
            title={open ? "折叠" : "展开"}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "▲" : "▼"}
          </button>
        </div>
      </div>
      {refreshing || notice ? (
        <div className={styles.note} role="status">
          {refreshing ? (isAggregate ? "正在更新聚合候选…" : "正在刷新模型目录和账号权限…") : notice}
        </div>
      ) : null}
      {err ? (
        <div className={styles.err} role="alert">
          {err}
        </div>
      ) : null}
      {open ? (
        <>
          <div className={styles.sum}>
            <span className={styles.ok}>
              可用 <b>{counts.usable}</b>
            </span>
            {unavailableCount > 0 ? (
              <span className={styles.warn}>
                无参与渠道 <b>{unavailableCount}</b>
              </span>
            ) : null}
            <span className={styles.warn}>
              部分限流 <b>{partialLimited}</b>
            </span>
            {restrictedCount > 0 && (
              <span className={styles.warn}>
                受限 <b>{restrictedCount}</b>
              </span>
            )}
            <span className={styles.bad}>
              全部限流 <b>{counts.limited}</b>
            </span>
            <span className={styles.mute}>
              已关闭 <b>{counts.off}</b>
            </span>
            <span className={styles.mute}>
              已下架 <b>{counts.dead}</b>
            </span>
            <span className={styles.mute}>
              共 <b>{counts.total}</b>
            </span>
          </div>
          <div className={styles.scroll}>
            {!data ? (
              <div className={styles.empty}>加载中…</div>
            ) : rows.length === 0 ? (
              <div className={styles.empty}>没有匹配的模型</div>
            ) : (
              rows.map((m: any) => {
                const key = provider.id + "\u0000" + m.id
                const isBusy = !!busy[key]
                const member = memberHintOf(m)
                const reset = fmtReset(m.nextResetAt)
                const catalogFailed = m.restriction === "catalog-failed"
                const hasChannelStats = isAggregate && typeof m.totalChannels === "number" && m.totalChannels > 0
                const accText = isAggregate
                  ? hasChannelStats
                    ? (m.activeChannels ?? 0) + "/" + m.totalChannels + " 渠道参与"
                    : "跨渠道"
                  : m.enabledAccounts > 0
                    ? m.usableAccounts + "/" + m.enabledAccounts + (catalogFailed ? " 号确认可用" : " 号可用")
                    : "无账号"
                const accTitle = isAggregate
                  ? hasChannelStats
                    ? "该聚合模型参与轮换的候选渠道数 / 总候选渠道数"
                    : "聚合路由不持有独立账号，复用各渠道账号与额度"
                  : catalogFailed
                    ? "部分账号的模型目录读取失败，暂时无法确认权限。请检查登录状态或网络后刷新。"
                    : "已启用账号中还能用该模型的比例"
                return (
                  <div
                    key={m.id}
                    className={styles.mrow}
                    data-state={m.state}
                    data-model={m.id}
                    data-member={member ? "true" : undefined}
                  >
                    <span className={styles.dot} />
                    <span className={styles.name} title={m.name || m.id}>
                      {m.name || m.id}
                    </span>
                    <code className={styles.id} title={m.id}>
                      {m.id}
                    </code>
                    <span
                      className={clsx(styles.tag, styles[m.state], m.state === "restricted" && member && styles.member)}
                      title={m.state === "restricted" && member ? member : undefined}
                    >
                      {stateText(m)}
                    </span>
                    {member && m.state !== "restricted" ? (
                      <span className={styles.member} title={member}>
                        会员专享
                      </span>
                    ) : null}
                    {reset ? (
                      <span className={styles.reset} title="限额重置时间">
                        {m.restriction === "quota" ? "重置 " : ""}
                        {reset}
                      </span>
                    ) : null}
                    <span className={styles.acc} title={accTitle}>
                      {accText}
                    </span>
                    <button
                      type="button"
                      className={styles.sw}
                      role="switch"
                      aria-checked={m.disabled ? "false" : "true"}
                      aria-label={(m.name || m.id) + " 是否启用"}
                      disabled={isBusy || refreshing}
                      onClick={() => onToggle(m)}
                    />
                  </div>
                )
              })
            )}
          </div>
          {data && data.accountsError ? (
            <div className={styles.err}>{data.accountsError} —— 限流状态不可信，请刷新重试</div>
          ) : null}
          <div className={styles.note}>
            {isAggregate ? (
              <>
                聚合路由本身不持有独立账号，请求会按各渠道的账号额度自动调度。右侧「X/Y
                渠道参与」表示当前参与轮换的候选渠道数，可在「轮换配置」中逐条调整；关闭此处开关后，下游{" "}
                <code>/v1/models</code> 不再列出该聚合模型。
              </>
            ) : (
              <>
                「可用」表示至少一个已启用账号可调用该模型。部分账号受限时，模型会同时出现在「可用」和「受限」中。「全部限流」＝
                所有已启用账号都在重置窗口内。关闭开关后下游 <code>/v1/models</code>{" "}
                不再列出该模型。标有「会员专享」的模型需要会员 / 订阅账号才能调用
                （鼠标悬停标签可看渠道给出的具体原因）。该标签仅在渠道上游下发限制原因时显示；未显示不代表一定无需会员，
                部分渠道的目录接口不提供此信息，调用时才会识别权益不足。
              </>
            )}
          </div>
        </>
      ) : null}
    </section>
  )
}
