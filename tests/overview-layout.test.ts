/** @vitest-environment jsdom */
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import less from "less"
import { expect, test } from "vite-plus/test"

test("总览宽表使用单列网格，避免窄侧栏挤压表格", async () => {
  const source = await readFile(join(process.cwd(), "web/pages/overview/index.module.less"), "utf8")
  const { css } = await less.render(source)
  const style = document.createElement("style")
  style.textContent = css
  document.head.append(style)
  try {
    const rules = Array.from(style.sheet?.cssRules ?? []) as CSSStyleRule[]
    const body = rules.find((rule) => rule.selectorText === ".body")
    expect(body?.style.getPropertyValue("grid-template-columns")).toBe("minmax(0px, 1fr)")
  } finally {
    style.remove()
  }
})
