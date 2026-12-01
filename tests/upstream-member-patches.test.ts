import assert from "node:assert/strict"
import { test } from "vite-plus/test"

const adapterModule = "../node_modules/dsh-providers-hub/lib/buddy-adapter.js"

function tier(id: string, label: string) {
  return {
    id,
    source: "tier",
    modelIds: [id],
    badge: { label },
    timeDeclared: false,
    standingEligible: true,
    priority: 200,
  }
}

test("已安装的上游补丁输出套餐限制，并排除免费套餐与普通促销", async () => {
  const { BuddyAdapter } = await import(adapterModule)
  const adapter = new BuddyAdapter({
    credentialRef: "test",
    resolveCredential: async () => ({
      access_token: "test",
      refresh_token: "test",
      expires_at: String(Date.now() + 3_600_000),
      token_type: "Bearer",
      scope: "",
      domain: "copilot.tencent.com",
    }),
    refresh: async () => {},
    fetchImpl: async () => new Response("", { status: 404 }),
    product: { id: "buddy", displayName: "Buddy", fallbackModels: undefined },
    fetchRemoteModels: async () => [
      { id: "pro", name: "Pro", promos: [tier("pro", "Pro Only"), tier("ultra", "Ultra Only")] },
      { id: "free", name: "Free", promos: [tier("free", "Free Only")] },
      {
        id: "sale",
        name: "Sale",
        promos: [{ ...tier("sale", "Free now"), source: "promotion" }],
      },
    ],
  })

  const models = await adapter.listModels("buddy")
  assert.equal(
    models.find((model: any) => model.id === "pro")?.description,
    "该模型仅限 Pro Only / Ultra Only 套餐会员使用",
  )
  assert.equal(models.find((model: any) => model.id === "free")?.description, undefined)
  assert.equal(models.find((model: any) => model.id === "sale")?.description, undefined)
})
