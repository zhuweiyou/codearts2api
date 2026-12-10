/** Narrow compatibility fix until dsh-providers-hub rejects premature Buddy EOF itself. */
import { readFile, rename, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const require = createRequire(process.argv[2] ? join(process.argv[2], "package.json") : import.meta.url)
const lib = dirname(require.resolve("dsh-providers-hub"))
const file = join(lib, "buddy-adapter.js")
const marker = "// codearts2api: reject premature Buddy EOF"
const source = await readFile(file, "utf8")
if (!source.includes(marker)) {
  const anchor = "        finally {\n            reader.releaseLock();\n        }\n        /**\n         * 本次响应"
  if (source.split(anchor).length !== 2) {
    throw new Error("Buddy stream compatibility anchor changed; verify EOF handling before upgrading upstream")
  }
  const fixed = source.replace(anchor,
    "        finally {\n            reader.releaseLock();\n        }\n" +
    `        ${marker}\n` +
    "        if (!loopDetected && !streamEnded && finishReason === undefined) {\n" +
    "            throw new LlmError(`${this.product.id}: upstream stream ended before finish`, 'TRANSPORT');\n" +
    "        }\n        /**\n         * 本次响应")
  const temp = `${file}.c2a-${process.pid}.tmp`
  await writeFile(temp, fixed, "utf8")
  await rename(temp, file)
}

// The public proxy cannot send pre-token heartbeats until fetch receives these headers.
const gatewayFile = join(lib, "openai-gateway", "server.js")
const gatewaySource = await readFile(gatewayFile, "utf8")
const gatewayMarker = "// codearts2api: flush SSE headers before model generation"
if (!gatewaySource.includes(gatewayMarker)) {
  const anchor = "            'access-control-allow-origin': '*',\n        });\n    };"
  if (gatewaySource.split(anchor).length !== 2) {
    throw new Error("Gateway SSE header anchor changed; verify pre-token heartbeats before upgrading upstream")
  }
  const fixed = gatewaySource.replace(anchor,
    "            'access-control-allow-origin': '*',\n        });\n" +
    `        ${gatewayMarker}\n` +
    "        response.flushHeaders();\n    };")
  const temp = `${gatewayFile}.c2a-${process.pid}.tmp`
  await writeFile(temp, fixed, "utf8")
  await rename(temp, gatewayFile)
}
