import clsx from "clsx"
import { useEffect, useId, useRef } from "react"

import { daysText, presetSet, sameSet, wd } from "../../utils/callers-format"
import styles from "./DaysDropdown.module.less"

const PRESETS: [string, string][] = [
  ["latest", "最近一天"],
  ["3", "最近 3 天"],
  ["7", "最近 7 天"],
  ["all", "全部"],
  ["none", "清空"],
]

export function DaysDropdown({
  days,
  daysOpen,
  setOpen,
  availableDays,
  toggleDay,
  applyPreset,
}: {
  days: string[]
  daysOpen: boolean
  setOpen: (v: boolean) => void
  availableDays: string[]
  toggleDay: (day: string) => void
  applyPreset: (kind: string) => void
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const panelId = useId()

  // 点击面板外部即收起（不吞这次点击）；与旧外壳 handleDaysClick 行为一致。
  useEffect(() => {
    if (!daysOpen) return
    function onDocMouseDown(event: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onDocMouseDown)
    return () => document.removeEventListener("mousedown", onDocMouseDown)
  }, [daysOpen, setOpen])

  return (
    <div className={clsx(styles.field, styles.fieldDays)} ref={wrapRef}>
      <label htmlFor={panelId}>日期（可多选，最多 31 天）</label>
      <div className={styles.dd} data-open={daysOpen ? "1" : "0"}>
        <button
          id={panelId}
          type="button"
          className={styles.ddbtn}
          aria-expanded={daysOpen}
          aria-controls={panelId + "-panel"}
          onClick={() => setOpen(!daysOpen)}
        >
          <span>{daysText(days)}</span>
          <span className={styles.ddarrow}>▾</span>
        </button>
        <div id={panelId + "-panel"} className={styles.ddpanel} hidden={!daysOpen}>
          <div className={styles.ddpre}>
            {PRESETS.map(([kind, label]) => {
              // 没有可用的调用日志时，所有 preset 的集合都是空集；如果继续按
              // sameSet 计算，它们会全部显示为「已选中」。这里直接禁用，避免
              // 空的「全部」预设造成“一点全选”的假象。
              const hasDays = availableDays.length > 0
              const on = hasDays && sameSet(presetSet(kind, availableDays) || [], days)
              return (
                <button
                  key={kind}
                  type="button"
                  className={clsx(styles.preset, on && styles.on)}
                  disabled={!hasDays}
                  onClick={() => {
                    if (hasDays) applyPreset(kind)
                  }}
                >
                  {label}
                </button>
              )
            })}
          </div>
          <div className={styles.ddlist}>
            {availableDays.length === 0 ? (
              <div className={styles.ddempty}>还没有任何调用日志</div>
            ) : (
              availableDays.map((day) => (
                <button
                  key={day}
                  type="button"
                  className={clsx(styles.ddrow, days.indexOf(day) >= 0 && styles.on)}
                  aria-pressed={days.indexOf(day) >= 0}
                  onClick={() => toggleDay(day)}
                >
                  <span className={styles.ddbox} aria-hidden="true" />
                  <span className={styles.ddlab}>{day}</span>
                  <span className={styles.ddw}>{wd(day)}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
