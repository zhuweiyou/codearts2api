import { describe, expect, test } from "vitest"

import { resolveVersion } from "../scripts/version.mjs"

describe("version stamp", () => {
  test("prefers an explicit valid release version", () => {
    expect(
      resolveVersion({
        env: { CODEARTS2API_VERSION: "v0.1.17" },
        gitDescribe: () => "v0.1.16",
        packageVersion: "0.1.0",
      }),
    ).toBe("0.1.17")
  })

  test("uses the exact Git tag when no explicit version is provided", () => {
    expect(resolveVersion({ env: {}, gitDescribe: () => "v0.1.16", packageVersion: "0.1.0" })).toBe("0.1.16")
  })

  test("falls back to the package version outside a Git checkout", () => {
    expect(resolveVersion({ env: {}, gitDescribe: () => "", packageVersion: "0.1.16" })).toBe("0.1.16")
  })

  test("ignores an invalid explicit version instead of displaying arbitrary text", () => {
    expect(
      resolveVersion({
        env: { CODEARTS2API_VERSION: "not-a-version" },
        gitDescribe: () => "",
        packageVersion: "0.1.16",
      }),
    ).toBe("0.1.16")
  })
})
