import { useEffect, useState } from "react"
import { useSearchParams } from "react-router-dom"

import { hostRpcCall } from "../../api/rpc"
import { ensureUpstreamPage } from "../../api/upstream"
import { AccountTokenUsage } from "./AccountTokenUsage"
import { CreditsStaleBadge } from "./CreditsStaleBadge"
import { DoubaoCookieGuide } from "./DoubaoCookieGuide"
import { MobileProviderPicker } from "./MobileProviderPicker"
import { ModelsPanelHost } from "./ModelsPanelHost"
import { RaccoonProxyPool } from "./RaccoonProxyPool"

function ChannelsView() {
  const [Page, setPage] = useState<React.ComponentType<any> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  useEffect(() => {
    let alive = true
    ensureUpstreamPage()
      .then((page) => {
        if (alive) setPage(() => page)
      })
      .catch((err: any) => {
        if (alive) setError(String(err?.message ?? err))
      })
    return () => {
      alive = false
    }
  }, [])
  useEffect(() => {
    if (!Page || searchParams.get("openSettings") !== "network") return
    window.dispatchEvent(new CustomEvent("dim-jh:open-settings", { detail: { section: "network" } }))
    const next = new URLSearchParams(searchParams)
    next.delete("openSettings")
    setSearchParams(next, { replace: true })
  }, [Page, searchParams, setSearchParams])
  if (error) {
    return <pre className="c2a-boot-error">管理界面加载失败：{error}</pre>
  }
  if (!Page) return <div className="boot">正在加载管理界面…</div>
  return <Page rpcCall={hostRpcCall} />
}

export default function ChannelsPage() {
  return (
    <div className="c2a-view" id="admin-root" data-view="channels">
      <ChannelsView />
      <DoubaoCookieGuide />
      <RaccoonProxyPool />
      <CreditsStaleBadge />
      <AccountTokenUsage />
      <MobileProviderPicker />
      <ModelsPanelHost />
    </div>
  )
}
