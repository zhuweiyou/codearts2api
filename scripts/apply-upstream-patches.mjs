import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const packageDir = fileURLToPath(new URL("../node_modules/dsh-providers-hub/", import.meta.url))
const patches = [
  ["trae-access.patch", "TRAE"],
  ["buddy-access.patch", "Buddy / WorkBuddy"],
  ["model-visibility.patch", "模型可见性"],
  ["developer-role.patch", "developer 角色兼容"],
  ["raccoon-refresh.patch", "Raccoon 续期串行化与失效标记"],
  ["refreshable-self-heal.patch", "账号池旧标记自愈"],
  ["model-rate-route.patch", "模型费率展示 ID 路由还原"],
  ["callback-login-sweep.patch", "回调式登录中止占位收口"],
]

if (!existsSync(join(packageDir, "package.json"))) {
  throw new Error("dsh-providers-hub 未安装，无法应用上游补丁")
}

function gitApply(patch, args) {
  return spawnSync("git", ["apply", ...args, patch], { cwd: packageDir, encoding: "utf8" })
}

for (const [filename, label] of patches) {
  const patch = fileURLToPath(new URL("../patches/" + filename, import.meta.url))
  const check = gitApply(patch, ["--check", "--whitespace=error-all"])
  if (check.status !== 0) {
    const applied = gitApply(patch, ["--reverse", "--check"])
    if (applied.status === 0) {
      console.log(`[patches] ${label} 上游补丁已应用`)
    } else {
      throw new Error(`${label} 上游补丁无法应用：${(check.stderr || check.stdout).trim()}`)
    }
  } else {
    const result = gitApply(patch, ["--whitespace=error-all"])
    if (result.status !== 0) throw new Error(`${label} 上游补丁应用失败：${result.stderr || result.stdout}`)
    console.log(`[patches] 已应用 ${label} 上游补丁`)
  }
}
