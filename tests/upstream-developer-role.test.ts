import assert from "node:assert/strict"
import { test } from "vite-plus/test"

const messagesModule = "../node_modules/dsh-providers-hub/lib/openai-gateway/messages.js"

test("Chat Completions 将 developer 消息兼容为 system 并保留顺序与内容", async () => {
  const { toGenerateOptions } = await import(messagesModule)
  const options = await toGenerateOptions(
    {
      model: "opencode/test-model",
      messages: [
        { role: "developer", content: "Follow the project rules." },
        { role: "system", content: "Be concise." },
        { role: "user", content: "Hello" },
      ],
    },
    new AbortController().signal,
  )

  assert.deepEqual(
    options.messages.map((message: any) => ({ role: message.role, text: message.content[0]?.text })),
    [
      { role: "system", text: "Follow the project rules." },
      { role: "system", text: "Be concise." },
      { role: "user", text: "Hello" },
    ],
  )
})
