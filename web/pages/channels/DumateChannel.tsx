/**
 * DuMate 并入「渠道管理」页：左侧 rail 补一行 + 右侧面板顶上。
 *
 * ## 为什么要在别人的页面里插一行
 *
 * DuMate 不走上游 `dsh-providers-hub`（它是第三方插件 `dsh-dumate-provider`
 * 注册进 `ctx.llm` 的 adapter），而上游的 rail 与面板都从它自己的 `PROVIDERS`
 * 表渲染 —— 没有 dumate 这一项。于是这里做两件事：
 *
 * ① 往 `.dim-jh-railScroll` 的「已打开」组**第一个位置**补一行，类名与结构逐字
 *    对齐上游 `renderProviderRow()` 的产物；
 * ② 选中时把上游 `.dim-jh-panel` 的既有内容整体藏起来，portal 进我们的面板。
 *
 * ## 面板为什么是 `section.dim-jh-accountSection` 直接挂 panel
 *
 * 上游的「账号管理 / 可用模型」二级 Tab 由 `ModelsPanelHost` 注入，它只在
 * `main.dim-jh-panel` 的**直接子节点**里找 `.dim-jh-accountSection`。所以我们的
 * 面板必须**自己就是**那个 section（而不是包在 `div.c2a-dumate-panel` 里），
 * 否则 Tab 栏不会出现 —— 这正是用户报障「缺少账号管理和可用模型的二级菜单」。
 *
 * 互斥显示改用「section 自身带 `c2a-dumate-panel` 类」：
 * `#admin-root:not(.c2a-dumate-active) .c2a-dumate-panel { display: none }`
 * —— 未激活时藏起来，激活后把显示权交给 `ModelsPanelHost`（它管 Tab 切换）。
 *
 * ## 选中态为什么只认点击（真实缺陷，别改回去）
 *
 * 第一版让 400ms 轮询读 `aria-selected` 决定选中态，实测**点了立刻被打回**：
 * 上游的选中态只存在它自己的 `selected` state 里，`dumate` 不在它的 `PROVIDERS`
 * 表里 ⇒ 那行永远不会变成 `aria-selected="true"` ⇒ 任何「上游有没有选中我」的
 * 判据恒为假，界面在两套面板之间闪。现在**点击是唯一真相**。
 *
 * ## 图标
 *
 * 用 DuMate 自己的图标（`F:\DuMate\DuMate.exe` 的 256px 图标资源，缩到 64px 后
 * 内联成 data URL）。与上游 `PROVIDER_ICONS.codearts` 等同一做法：内联、不依赖
 * 运行时文件。⚠️ 不要再「借用 rail 里第一个 `<img>`」—— 那会显示别家的标。
 */

import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import DumatePage from "../dumate/index"

/** DuMate 图标：从 `DuMate.exe` 的图标资源提取（64×64 PNG，与 rail 的 20px 显示同源）。 */
const DUMATE_ICON =
  "data:image/png;base64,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"

const RAIL_SELECTOR = ".dim-jh-railScroll"
const PANEL_SELECTOR = "main.dim-jh-panel"
const ROW_SELECTOR = ".dim-jh-providerRow[data-provider]"
/** 激活类：加在 `#admin-root` 上，让 CSS 压掉上游那行的选中高亮。 */
const ACTIVE_CLASS = "c2a-dumate-active"
const OWN_ROW_ATTR = "data-c2a-dumate-row"
const PROVIDER_ID = "dumate"

export function DumateChannel() {
  const [railHost, setRailHost] = useState<HTMLDivElement | null>(null)
  const [panelHost, setPanelHost] = useState<HTMLElement | null>(null)
  const [selected, setSelected] = useState(false)
  const selectedRef = useRef(false)

  useEffect(() => {
    let railEl: HTMLDivElement | null = null
    let panelEl: HTMLDivElement | null = null

    const ownRow = (): HTMLElement | null => document.querySelector<HTMLElement>(`${ROW_SELECTOR}[${OWN_ROW_ATTR}]`)

    /**
     * 把 rail 行挂到「已打开」组的**第一个位置**。
     *
     * 两次实测的位置问题，都别改回去：append 到 railScroll 末尾 ⇒ 落在「已关闭」
     * 之后 y≈2224px；挂到「已打开」组末尾 ⇒ y≈1572px（前面压着 23 个渠道）。
     * 只有第一个位置（y≈284）才与其它渠道「点开就在眼前」一致。
     */
    const mountRail = (railScroll: HTMLElement, slot: HTMLElement) => {
      const groups = Array.from(railScroll.querySelectorAll<HTMLElement>(".dim-jh-railGroup"))
      const openGroup = groups.find((group) =>
        (group.querySelector(".dim-jh-railGroupTitle")?.textContent ?? "").startsWith("已打开"),
      )
      if (openGroup === undefined) {
        if (slot.parentNode !== railScroll) railScroll.appendChild(slot)
        return
      }
      const title = openGroup.querySelector(".dim-jh-railGroupTitle")
      if (slot.parentNode === openGroup && slot.previousElementSibling === title) return
      openGroup.insertBefore(slot, title?.nextElementSibling ?? null)
    }

    const sync = () => {
      const railScroll = document.querySelector<HTMLElement>(RAIL_SELECTOR)
      const panel = document.querySelector<HTMLElement>(PANEL_SELECTOR)
      if (!railScroll || !panel) return

      if (!railEl || !railEl.isConnected) {
        railEl = document.createElement("div")
        railEl.className = "c2a-dumate-rail-slot"
      }
      mountRail(railScroll, railEl)
      setRailHost(railEl)

      if (!panelEl || !panelEl.isConnected) {
        panelEl = document.createElement("div")
        panelEl.className = "c2a-dumate-panel-host"
      }
      if (panelEl.parentNode !== panel) panel.appendChild(panelEl)
      setPanelHost(panelEl)

      // 我们那一行被上游重渲染带走 ⇒ 选中态作废（否则会留下「面板是我们的、
      // rail 里却没有对应行」的悬空状态）。
      if (selectedRef.current && ownRow() === null) {
        selectedRef.current = false
        setSelected(false)
      }
    }

    sync()
    const timer = window.setInterval(sync, 400)

    /** 点击路径：点我们 → 选中；点别家 → 让位。 */
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const row = target?.closest?.(ROW_SELECTOR) as HTMLElement | null
      if (row === null) return
      const mine = row.getAttribute(OWN_ROW_ATTR) !== null || row.getAttribute("data-provider") === PROVIDER_ID
      selectedRef.current = mine
      setSelected(mine)
    }
    document.addEventListener("click", onClick, true)

    return () => {
      window.clearInterval(timer)
      document.removeEventListener("click", onClick, true)
      railEl?.parentNode?.removeChild(railEl)
      panelEl?.parentNode?.removeChild(panelEl)
      selectedRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 互斥显示：激活时给 #admin-root 加类，上游面板内容整体隐藏。
  useEffect(() => {
    const root = document.getElementById("admin-root")
    if (!root) return
    root.classList.toggle(ACTIVE_CLASS, selected)
    return () => root.classList.remove(ACTIVE_CLASS)
  }, [selected])

  return (
    <>
      {railHost
        ? createPortal(
            // 结构与上游 renderProviderRow 的产物逐项对齐（`data-pinned` 不设，
            // 因为 dumate 不参与「跨渠道」聚合）。
            <div className="dim-jh-providerRow" data-provider={PROVIDER_ID} {...{ [OWN_ROW_ATTR]: "1" }}>
              <button
                type="button"
                role="tab"
                className="dim-jh-provider"
                aria-selected={selected ? "true" : "false"}
                title="DuMate"
                onClick={() => {
                  selectedRef.current = true
                  setSelected(true)
                }}
              >
                {/* ⚠️ 图标容器必须套 .dim-jh-providerIcon：上游的 20px 尺寸 / 圆角 /
                    阴影全在这个类上，直接放 <img> 会变成 30px 裸图。 */}
                <span className="dim-jh-providerIcon dumate">
                  <img src={DUMATE_ICON} alt="" width={20} height={20} />
                </span>
                <span className="dim-jh-providerLabel">
                  <strong>DuMate</strong>
                </span>
              </button>
            </div>,
            railHost,
          )
        : null}
      {selected && panelHost ? createPortal(<DumatePage />, panelHost) : null}
    </>
  )
}
