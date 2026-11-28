import { describe, expect, test } from "vitest"

import {
  compareVersions,
  gitProxyEnv,
  normalizeProxyUrl,
  parseRelease,
  proxiedUrl,
  proxyGithubTarballs,
} from "../src/modules/update/update-source.ts"

describe("update source", () => {
  test("normalizes the built-in proxy and rejects unsafe proxy URLs", () => {
    expect(normalizeProxyUrl("")).toBe("https://gh-proxy.com/")
    expect(normalizeProxyUrl(" https://example.com/proxy/ ")).toBe("https://example.com/proxy")
    expect(() => normalizeProxyUrl("file:///tmp/proxy")).toThrow("代理")
    expect(() => normalizeProxyUrl("https://user:pass@example.com/")).toThrow("代理")
    expect(() => normalizeProxyUrl("https://example.com/?token=secret")).toThrow("代理")
  })

  test("prefixes GitHub URLs exactly once", () => {
    expect(proxiedUrl("https://gh-proxy.com/", "https://github.com/a/b.git")).toBe(
      "https://gh-proxy.com/https://github.com/a/b.git",
    )
    expect(proxiedUrl("https://gh-proxy.com", "https://gh-proxy.com/https://github.com/a/b.git")).toBe(
      "https://gh-proxy.com/https://github.com/a/b.git",
    )
  })

  test("injects Git and codeload insteadOf rules without changing the process environment", () => {
    expect(gitProxyEnv("https://gh-proxy.com/")).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "url.https://gh-proxy.com/https://github.com/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_CONFIG_KEY_1: "url.https://gh-proxy.com/https://codeload.github.com/.insteadOf",
      GIT_CONFIG_VALUE_1: "https://codeload.github.com/",
    })
  })

  test("rewrites only GitHub dependency tarballs in the staged lockfile", () => {
    const lockfile = [
      "packages:",
      "  upstream@https://codeload.github.com/a/b/tar.gz/abc:",
      "    resolution: {gitHosted: true, integrity: sha512-test, tarball: https://codeload.github.com/a/b/tar.gz/abc}",
      "  other@https://github.com/c/d/archive/def.tar.gz:",
      "    resolution: {tarball: https://github.com/c/d/archive/def.tar.gz}",
      "  registry@https://registry.example.com/pkg.tgz:",
      "    resolution:",
      "      tarball: https://registry.example.com/pkg.tgz",
      "",
    ].join("\n")
    const proxied = proxyGithubTarballs("https://gh-proxy.com/", lockfile)
    expect(proxied).toContain("tarball: https://gh-proxy.com/https://codeload.github.com/a/b/tar.gz/abc")
    expect(proxied).toContain("tarball: https://gh-proxy.com/https://github.com/c/d/archive/def.tar.gz")
    expect(proxied).toContain("tarball: https://registry.example.com/pkg.tgz")
    expect(proxied.match(/gh-proxy\.com/g)).toHaveLength(2)
  })

  test("compares release versions numerically without treating unknown builds as older", () => {
    expect(compareVersions("0.1.9", "0.1.10")).toBe(-1)
    expect(compareVersions("v0.1.10", "0.1.10")).toBe(0)
    expect(compareVersions("0.2.0", "0.1.99")).toBe(1)
    expect(compareVersions("development", "0.1.10")).toBe(1)
  })

  test("rejects draft and prerelease releases", () => {
    expect(
      parseRelease({ tag_name: "v0.1.17", name: "v0.1.17", draft: false, prerelease: false, body: "notes" }),
    ).toEqual({
      tag: "v0.1.17",
      version: "0.1.17",
      name: "v0.1.17",
      body: "notes",
      url: undefined,
      publishedAt: undefined,
    })
    expect(() => parseRelease({ tag_name: "v0.1.17", draft: true })).toThrow("草稿")
    expect(() => parseRelease({ tag_name: "v0.1.17-beta.1", prerelease: false })).toThrow("版本号")
  })
})
