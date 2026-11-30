import { rpcCall } from "./rpc"

export type ProxyMode = "inherit" | "direct" | "proxy"
export type ProxyOrigin = "panel" | "network.yaml" | "environment" | "builtin"
export type ProxyTier = { panelMode: ProxyMode; mode: ProxyMode; label: string; origin: ProxyOrigin }
export type NetworkChannel = { id: string; name: string }
export type NetworkSettings = {
  global: ProxyTier
  channels: Array<NetworkChannel & { setting: ProxyTier; inheritsGlobal: boolean }>
  noProxy: string[]
  builtinNoProxy: string[]
  inheritedNoProxy: string[]
}

const SETTINGS_CHANGED = "dim-jh:network-settings-changed"

export async function getNetworkSettings(signal?: AbortSignal): Promise<NetworkSettings> {
  return (await rpcCall("network.settings.get", {}, signal)) as NetworkSettings
}

export function onNetworkSettingsChanged(listener: () => void) {
  window.addEventListener(SETTINGS_CHANGED, listener)
  return () => window.removeEventListener(SETTINGS_CHANGED, listener)
}
