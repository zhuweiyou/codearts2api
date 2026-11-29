/** @vitest-environment jsdom */
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import less from "less"
import { expect, test } from "vite-plus/test"

async function compiledStyleRules(file: string) {
  const source = await readFile(join(process.cwd(), file), "utf8")
  const { css } = await less.render(source)
  const style = document.createElement("style")
  style.textContent = css
  document.head.append(style)
  try {
    return Array.from(style.sheet?.cssRules ?? []) as CSSRule[]
  } finally {
    style.remove()
  }
}

async function mediaStyleRules(query: string) {
  return (await compiledStyleRules("web/App.less"))
    .filter((rule) => rule.type === CSSRule.MEDIA_RULE && (rule as CSSMediaRule).conditionText.includes(query))
    .flatMap((rule) => Array.from((rule as CSSMediaRule).cssRules))
    .filter((rule) => rule.type === CSSRule.STYLE_RULE) as CSSStyleRule[]
}

test("跟随系统深色时仍使用高对比度辅助文字", async () => {
  const root = (await mediaStyleRules("prefers-color-scheme: dark")).find(
    (rule) => rule.selectorText === ":root:not([data-theme])",
  )

  expect(root?.style.getPropertyValue("--c2a-text-2")).toBe("#c2c8d0")
  expect(root?.style.getPropertyValue("--c2a-text-3")).toBe("#a0a8b3")
})

test("移动端更多操作菜单限高并可滚动", async () => {
  const menu = (await mediaStyleRules("max-width: 720px")).find((rule) => rule.selectorText === ".c2a-actions--open")

  expect(menu?.style.getPropertyValue("max-height")).toContain("100dvh")
  expect(menu?.style.getPropertyValue("overflow-y")).toBe("auto")
})

test("顶栏与移动底栏不覆盖上游弹窗", async () => {
  const rules = await compiledStyleRules("web/App.less")
  const topbar = rules.find(
    (rule) => rule.type === CSSRule.STYLE_RULE && (rule as CSSStyleRule).selectorText === ".c2a-topbar",
  )
  const bottomNav = (await mediaStyleRules("max-width: 720px")).find((rule) => rule.selectorText === ".c2a-bottom-nav")

  expect(Number.parseInt(topbar?.style.getPropertyValue("z-index") ?? "", 10)).toBeLessThan(3000)
  expect(Number.parseInt(bottomNav?.style.getPropertyValue("z-index") ?? "", 10)).toBeLessThan(3000)
})

function luminance(hex: string) {
  const value = hex.replace("#", "")
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(value.slice(offset, offset + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

function contrast(foreground: string, background: string) {
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

test("总览卡片辅助文字在浅色与深色主题均达到 AA 对比度", async () => {
  const appRules = await compiledStyleRules("web/App.less")
  const styleRules = appRules.filter((rule) => rule.type === CSSRule.STYLE_RULE) as CSSStyleRule[]
  const light = styleRules.find((rule) => rule.selectorText === ":root" && rule.style.getPropertyValue("--c2a-text-3"))!
  const dark = styleRules.find((rule) => rule.selectorText === ':root[data-theme="dark"]')!
  const systemDark = (await mediaStyleRules("prefers-color-scheme: dark")).find(
    (rule) => rule.selectorText === ":root:not([data-theme])",
  )!
  const cards = (await compiledStyleRules("web/pages/overview/Card.module.less")).filter(
    (rule) => rule.type === CSSRule.STYLE_RULE,
  ) as CSSStyleRule[]

  for (const selector of [".card .k", ".card .v .u", ".card .f"]) {
    expect(cards.find((rule) => rule.selectorText === selector)?.style.getPropertyValue("color")).toBe(
      "var(--c2a-text-3)",
    )
  }
  for (const theme of [light, dark, systemDark]) {
    const text = theme.style.getPropertyValue("--c2a-text-3")
    const surface = theme.style.getPropertyValue("--dsw-alias-bg-layer-3") || "#ffffff"
    expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5)
  }
})

test("总览表格辅助文字使用高对比度主题色", async () => {
  const rules = (await compiledStyleRules("web/pages/overview/sections.module.less")).filter(
    (rule) => rule.type === CSSRule.STYLE_RULE,
  ) as CSSStyleRule[]
  const header = rules.find((rule) => rule.selectorText === ".tbl th")
  const muted = rules.find((rule) => rule.selectorText === ".muted")

  expect(header?.style.getPropertyValue("color")).toBe("var(--c2a-text-3)")
  expect(muted?.style.getPropertyValue("color")).toBe("var(--c2a-text-3)")
})
