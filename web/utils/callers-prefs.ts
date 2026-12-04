/** 调用方视图的本地偏好（自动刷新开关）。 */
const AUTO_KEY = "c2a-rec-auto"

export function readAutoOn(): boolean {
  try {
    return window.localStorage.getItem(AUTO_KEY) !== "0"
  } catch {
    return true
  }
}

export function writeAutoOn(on: boolean): void {
  try {
    const ls = window.localStorage
    if (on) ls.removeItem(AUTO_KEY)
    else ls.setItem(AUTO_KEY, "0")
  } catch {
    /* ignore */
  }
}
