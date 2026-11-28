import { useEffect, useState } from "react"
import { Link, useLocation } from "react-router-dom"

import { getUpdateStatus, UPDATE_STATUS_EVENT, type UpdateState } from "../api/update"

export function VersionBadge() {
  const [state, setState] = useState<UpdateState | null>(null)
  const location = useLocation()

  useEffect(() => {
    let alive = true
    const refresh = () => {
      void getUpdateStatus().then(
        (value) => {
          if (alive) setState(value)
        },
        () => undefined,
      )
    }
    refresh()
    window.addEventListener(UPDATE_STATUS_EVENT, refresh)
    return () => {
      alive = false
      window.removeEventListener(UPDATE_STATUS_EVENT, refresh)
    }
  }, [location.pathname])

  if (!state) return null
  return (
    <Link
      className="c2a-btn c2a-btn--ghost c2a-version"
      to="/update"
      title={state.updateAvailable ? `发现新版本 ${state.latest?.version ?? ""}` : "查看版本与更新日志"}
      aria-label={`当前版本 v${state.currentVersion}，打开更新页面`}
    >
      <span className={state.updateAvailable ? "c2a-version-dot" : ""} aria-hidden="true"></span>v{state.currentVersion}
    </Link>
  )
}
