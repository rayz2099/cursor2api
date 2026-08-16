import { join } from "node:path"
import type { AppCfg } from "../config"

export type AgentDelta = { text: string; thinking: string }

/**
 * 通过 Python h2 BiDi bridge 调 agent.v1.AgentService/Run.
 * why: Bun/Node 内置 http2 对本 BiDi 握手不稳定; 已验证 h2 库路径可用.
 */
export async function agentRunStream(
  cfg: AppCfg,
  accessToken: string,
  prompt: string,
  model: string,
  signal: AbortSignal | undefined,
  onDelta: (d: AgentDelta) => void,
): Promise<{ text: string; thinking: string }> {
  const bridge = join(import.meta.dir, "../../scripts/agent_run_bridge.py")
  const proc = Bun.spawn([cfg.pythonBin, bridge], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })

  const onAbort = () => proc.kill()
  if (signal) {
    if (signal.aborted) {
      onAbort()
      throw new Error("aborted")
    }
    signal.addEventListener("abort", onAbort, { once: true })
  }

  const payload = JSON.stringify({
    token: stripUserPrefix(accessToken),
    prompt,
    model,
    clientVersion: cfg.clientVersion,
  })
  proc.stdin.write(payload + "\n")
  await proc.stdin.end()

  let text = ""
  let thinking = ""
  const reader = proc.stdout.getReader()
  const dec = new TextDecoder()
  let buf = ""

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split("\n")
      buf = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const msg = JSON.parse(trimmed) as {
          type: string
          text?: string
          thinking?: string
          message?: string
        }
        if (msg.type === "delta" && msg.text) {
          text += msg.text
          onDelta({ text: msg.text, thinking: "" })
        } else if (msg.type === "thinking" && msg.text) {
          thinking += msg.text
          onDelta({ text: "", thinking: msg.text })
        } else if (msg.type === "done") {
          text = msg.text ?? text
          thinking = msg.thinking ?? thinking
        } else if (msg.type === "error") {
          throw new Error(msg.message || "bridge error")
        }
      }
    }
    const code = await proc.exited
    if (code !== 0) {
      const err = await new Response(proc.stderr).text()
      throw new Error(err.trim() || `bridge exited ${code}`)
    }
    return { text, thinking }
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
}

function stripUserPrefix(token: string): string {
  if (token.includes("%3A%3A")) return token.split("%3A%3A")[1] ?? token
  if (token.includes("::")) return token.split("::")[1] ?? token
  return token
}
