import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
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
  ["callback-login-sweep.patch", "全渠道登录中止占位收口"],
  ["expiry-priority.patch", "直连选号临期/当日优先"],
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

// 到期文案：凭据本身不带到期时间的渠道（密钥型 / 令牌无 exp），上游卡片显示「未知」
// 易被误读为故障。改为如实的「无到期信息」。幂等：已替换则跳过。
const clientFile = join(packageDir, "lib/client/jet-hub.js")
if (existsSync(clientFile)) {
  const src = readFileSync(clientFile, "utf8")
  const from = 'account.refreshable ? " · 自动续期" : ""}` : "未知"'
  const to = 'account.refreshable ? " · 自动续期" : ""}` : "无到期信息"'
  if (src.includes(from)) {
    writeFileSync(clientFile, src.replace(from, to))
    console.log("[patches] 已应用 到期文案（未知→无到期信息）")
  } else {
    console.log("[patches] 到期文案 已应用或上游已变更")
  }
}
