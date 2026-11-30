import { useEffect, useState } from "react"
import { Link } from "react-router-dom"

import { getNetworkSettings, onNetworkSettingsChanged } from "../../api/network-settings"
import styles from "./index.module.less"

export function NetworkProxyNotice({ active }: { active: boolean }) {
  const [count, setCount] = useState<number>()

  useEffect(() => {
    if (!active) return
    let pending: AbortController | undefined
    function refresh() {
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      void getNetworkSettings(controller.signal).then(
        (value) => {
          if (controller.signal.aborted) return
          setCount(
            value.global.mode === "proxy"
              ? value.channels.filter((channel) => channel.inheritsGlobal).length
              : undefined,
          )
        },
        () => {
          if (!controller.signal.aborted) setCount(undefined)
        },
      )
    }
    refresh()
    const unsubscribe = onNetworkSettingsChanged(refresh)
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh()
    }, 30_000)
    return () => {
      pending?.abort()
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [active])

  if (!active || count === undefined) return null
  return (
    <aside className={styles.proxyNotice} aria-label="全局代理状态">
      <span>全局代理已启用，影响 {count} 个渠道</span>
      <Link to="/channels?openSettings=network">前往设置</Link>
    </aside>
  )
}
