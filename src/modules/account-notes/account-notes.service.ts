/**
 * 账号备注（我们自己的存储，不改上游账号池）。
 *
 * 以「凭据 ref」（形如 `RACCOON_ACCOUNT_XXXXXXXX`）为键 —— 它唯一且稳定地标识一个账号，
 * 并且**直接显示在渠道页账号卡片上**，前端注入时无需知道上游 accountId。
 */
import { mkdir, readFile, writeFile, rename } from "node:fs/promises"
import { join, dirname } from "node:path"

const MAX_NOTE_LEN = 10

export interface AccountNotes {
  list(): Promise<Record<string, string>>
  set(ref: string, note: string): Promise<Record<string, string>>
}

export function createAccountNotes({ home }: { home: string }): AccountNotes {
  const file = join(home, "account-notes.json")

  async function readAll(): Promise<Record<string, string>> {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"))
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim().length > 0) out[key] = value
      }
      return out
    } catch {
      return {}
    }
  }

  async function writeAll(map: Record<string, string>): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    await writeFile(tmp, JSON.stringify(map, null, 2) + "\n", { mode: 0o600 })
    await rename(tmp, file)
  }

  return {
    async list() {
      return await readAll()
    },
    async set(ref: string, note: string) {
      const key = String(ref ?? "").trim()
      if (key.length === 0 || key.length > 128) throw new Error("ref 不合法")
      // 按码点截断（emoji 等代理对不会被切成半个），任意字符均可。
      const value = Array.from(String(note ?? "").trim())
        .slice(0, MAX_NOTE_LEN)
        .join("")
      const map = await readAll()
      if (value.length === 0) delete map[key]
      else map[key] = value
      await writeAll(map)
      return map
    },
  }
}
