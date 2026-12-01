import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const packageDir = fileURLToPath(new URL("../node_modules/dsh-providers-hub/", import.meta.url))
const patch = fileURLToPath(new URL("../patches/trae-access.patch", import.meta.url))

if (!existsSync(join(packageDir, "package.json"))) {
  throw new Error("dsh-providers-hub 未安装，无法应用 TRAE 会员模型补丁")
}

function gitApply(args) {
  return spawnSync("git", ["apply", ...args, patch], { cwd: packageDir, encoding: "utf8" })
}

const check = gitApply(["--check", "--whitespace=error-all"])
if (check.status !== 0) {
  const applied = gitApply(["--reverse", "--check"])
  if (applied.status === 0) {
    console.log("[patches] TRAE 会员模型补丁已应用")
  } else {
    throw new Error(`TRAE 会员模型补丁无法应用：${(check.stderr || check.stdout).trim()}`)
  }
} else {
  const result = gitApply(["--whitespace=error-all"])
  if (result.status !== 0) throw new Error(`TRAE 会员模型补丁应用失败：${result.stderr || result.stdout}`)
  console.log("[patches] 已应用 TRAE 会员模型补丁")
}
