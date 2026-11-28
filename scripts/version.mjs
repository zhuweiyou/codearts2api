import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const VERSION_FILE = join(ROOT, "src/generated/version.ts")
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function resolveVersion({ env = process.env, gitDescribe, packageVersion }) {
  const normalize = (value) => {
    const match = SEMVER.exec(String(value ?? "").trim())
    if (!match) return undefined
    return `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ""}`
  }

  const explicit = normalize(env.CODEARTS2API_VERSION)
  if (explicit) return explicit

  let described
  try {
    described = gitDescribe
      ? gitDescribe()
      : execFileSync("git", ["describe", "--tags", "--always", "--dirty"], { cwd: ROOT, encoding: "utf8" }).trim()
  } catch {
    described = ""
  }
  const tagged = normalize(described)
  if (tagged) return tagged

  return normalize(packageVersion) ?? "0.0.0"
}

export async function writeVersionFile() {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"))
  const version = resolveVersion({ packageVersion: pkg.version })
  await mkdir(dirname(VERSION_FILE), { recursive: true })
  await writeFile(VERSION_FILE, `export const APP_VERSION = ${JSON.stringify(version)}\n`)
  return version
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const version = await writeVersionFile()
  console.log(`[version] ${version}`)
}
