/** 宿主：在渠道面板顶部挂双 Tab，模型面板默认隐藏；聚合渠道改用「轮换配置 / 模型开关」。 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { createPortal } from "react-dom"

import { ModelsPanel } from "./ModelsPanel"
import styles from "./ModelsPanelHost.module.less"

type Tab = "account" | "models"

const DEFAULT_TABS: Array<{ id: Tab; label: string }> = [
  { id: "account", label: "账号管理" },
  { id: "models", label: "可用模型" },
]

const AGGREGATE_TABS: Array<{ id: Tab; label: string }> = [
  { id: "account", label: "轮换配置" },
  { id: "models", label: "模型开关" },
]

function directProviderSection(panel: HTMLElement): HTMLElement | null {
  return (
    (Array.from(panel.children).find(
      (child) => child.classList.contains("dim-jh-accountSection") || child.classList.contains("dim-jh-aggPanel"),
    ) as HTMLElement | undefined) ?? null
  )
}

function selectedProviderId(): string {
  const button = document.querySelector<HTMLButtonElement>(
    '.dim-jh-providerRow[data-provider] button.dim-jh-provider[aria-selected="true"]',
  )
  return button?.closest<HTMLElement>(".dim-jh-providerRow[data-provider]")?.getAttribute("data-provider") || ""
}

export function ModelsPanelHost() {
  const [tabHost, setTabHost] = useState<HTMLDivElement | null>(null)
  const [modelHost, setModelHost] = useState<HTMLDivElement | null>(null)
  const [active, setActive] = useState<Tab>("account")
  const [isAggregate, setIsAggregate] = useState(false)
  const activeRef = useRef<Tab>("account")
  const providerRef = useRef("")
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({})

  activeRef.current = active
  const tabMeta = isAggregate ? AGGREGATE_TABS : DEFAULT_TABS
  const tabListLabel = isAggregate ? "轮换配置与模型开关" : "账号管理与可用模型"

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, id: Tab) {
    const index = tabMeta.findIndex((item) => item.id === id)
    let next = index
    if (event.key === "ArrowRight") next = (index + 1) % tabMeta.length
    else if (event.key === "ArrowLeft") next = (index - 1 + tabMeta.length) % tabMeta.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = tabMeta.length - 1
    else return
    event.preventDefault()
    const nextId = tabMeta[next].id
    setActive(nextId)
    tabRefs.current[nextId]?.focus()
  }

  useEffect(() => {
    let tabEl: HTMLDivElement | null = null
    let modelEl: HTMLDivElement | null = null

    const sync = () => {
      const panel = document.querySelector<HTMLElement>("main.dim-jh-panel")
      if (!panel) return
      const section = directProviderSection(panel)

      // 切换渠道时回到默认的第一个 Tab，并同步是否为聚合渠道。
      const provider = selectedProviderId()
      const nextAggregate = provider === "aggregate" || Boolean(section?.classList.contains("dim-jh-aggPanel"))
      setIsAggregate((prev) => (prev === nextAggregate ? prev : nextAggregate))
      if (provider !== providerRef.current) {
        providerRef.current = provider
        activeRef.current = "account"
        setActive("account")
      }

      const showTabs = section !== null
      // Tab 栏固定时由面板内部的内容区滚动，禁止整块 panel 自己滚，
      // 否则滚动会把 Tab 顶到内容上方（移动端会看到列表行从 Tab 上方穿出）。
      panel.style.overflow = showTabs ? "hidden" : ""
      if (tabEl) tabEl.style.display = showTabs ? "" : "none"
      if (section) {
        section.classList.add(styles.accountScroll)
        section.style.display = activeRef.current === "models" ? "none" : ""
        section.id = "c2a-channel-panel-account"
        section.setAttribute("role", "tabpanel")
        section.setAttribute("aria-labelledby", "c2a-channel-tab-account")
      }
      if (modelEl) modelEl.style.display = showTabs && activeRef.current === "models" ? "" : "none"
    }

    const ensure = () => {
      const panel = document.querySelector<HTMLElement>("main.dim-jh-panel")
      if (!panel) return
      if (!tabEl) {
        tabEl = document.createElement("div")
        tabEl.setAttribute("data-c2a-tabs", "1")
        tabEl.className = styles.tabsHost
      }
      if (!modelEl) {
        modelEl = document.createElement("div")
        modelEl.setAttribute("data-c2a-models", "1")
        modelEl.id = "c2a-channel-panel-models"
        modelEl.setAttribute("role", "tabpanel")
        modelEl.setAttribute("aria-labelledby", "c2a-channel-tab-models")
        modelEl.className = styles.modelsHost
        modelEl.style.display = "none"
      }
      if (tabEl.parentElement !== panel) panel.insertBefore(tabEl, panel.firstChild)
      if (modelEl.parentElement !== panel) panel.insertBefore(modelEl, tabEl.nextSibling)
      setTabHost(tabEl)
      setModelHost(modelEl)
      sync()
    }

    ensure()
    const observer = new MutationObserver(() => ensure())
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-selected", "data-provider"],
    })
    return () => {
      observer.disconnect()
      tabEl?.remove()
      modelEl?.remove()
    }
  }, [])

  useEffect(() => {
    const panel = document.querySelector<HTMLElement>("main.dim-jh-panel")
    if (!panel) return
    const section = directProviderSection(panel)
    panel.style.overflow = section !== null ? "hidden" : ""
    if (section) {
      section.classList.add(styles.accountScroll)
      section.style.display = active === "models" ? "none" : ""
    }
    if (modelHost) modelHost.style.display = section !== null && active === "models" ? "" : "none"
  }, [active, modelHost])

  return (
    <>
      {tabHost
        ? createPortal(
            <div className={styles.tabs} role="tablist" aria-label={tabListLabel}>
              {tabMeta.map((item) => (
                <div key={item.id} className={styles.tabItem}>
                  <button
                    ref={(el) => {
                      tabRefs.current[item.id] = el
                    }}
                    id={"c2a-channel-tab-" + item.id}
                    type="button"
                    role="tab"
                    className={styles.tab}
                    aria-selected={active === item.id}
                    aria-controls={"c2a-channel-panel-" + item.id}
                    tabIndex={active === item.id ? 0 : -1}
                    onClick={() => setActive(item.id)}
                    onKeyDown={(event) => onTabKeyDown(event, item.id)}
                  >
                    {item.label}
                  </button>
                </div>
              ))}
            </div>,
            tabHost,
          )
        : null}
      {modelHost ? createPortal(<ModelsPanel active={active === "models"} />, modelHost) : null}
    </>
  )
}
