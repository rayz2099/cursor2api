import type { AppCfg } from "./config"
import { mapUsage } from "./openai"
import type { AgentEvt, AgentRes, ModelItem, Usage } from "./types"

/** 封装官方 cursor-agent CLI, 用登录态而不是反代私有协议. */
export class AgentRunner {
  constructor(private readonly cfg: AppCfg) {}

  async status(): Promise<{ ok: boolean; detail: string }> {
    const out = await this.run(["status"])
    const detail = out.trim()
    const ok = detail.includes("Logged in") || detail.includes("✓")
    return { ok, detail }
  }

  async listModels(): Promise<ModelItem[]> {
    const out = await this.run(["--list-models"])
    const created = Math.floor(Date.now() / 1000)
    const models: ModelItem[] = []
    for (const line of out.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("Available models")) continue
      const [id, name] = trimmed.split(" - ")
      if (!id) continue
      models.push({
        id: id.trim(),
        object: "model",
        created,
        owned_by: name?.trim() || "cursor",
      })
    }
    return models
  }

  async runOnce(
    prompt: string,
    model: string,
    signal: AbortSignal,
  ): Promise<AgentRes> {
    const args = this.baseArgs(prompt, model)
    args.push("--output-format", "json")
    const out = await this.run(args, signal)
    const evt = JSON.parse(out.trim()) as AgentEvt
    if (evt.is_error || evt.subtype === "error") {
      throw new Error(evt.result || "agent error")
    }
    return {
      text: evt.result ?? "",
      sessionId: evt.session_id ?? "",
      usage: mapUsage(evt.usage),
    }
  }

  /** stream-json 的 assistant 文本是累积的, 只把增量吐给 SSE. */
  async runStream(
    prompt: string,
    model: string,
    signal: AbortSignal,
    onDelta: (text: string) => void,
  ): Promise<AgentRes> {
    const args = this.baseArgs(prompt, model)
    args.push("--output-format", "stream-json", "--stream-partial-output")

    let sentLen = 0
    let finalText = ""
    let sessionId = ""
    let usage: Usage | undefined

    await this.spawnLines(args, signal, (line) => {
      const evt = JSON.parse(line) as AgentEvt
      if (evt.type === "assistant") {
        const text = this.asstText(evt)
        if (text.length <= sentLen) return
        const delta = text.slice(sentLen)
        sentLen = text.length
        finalText = text
        onDelta(delta)
        return
      }
      if (evt.type === "result") {
        if (evt.is_error) throw new Error(evt.result || "agent error")
        finalText = evt.result || finalText
        sessionId = evt.session_id ?? sessionId
        usage = mapUsage(evt.usage)
      }
    })

    return { text: finalText, sessionId, usage }
  }

  private baseArgs(prompt: string, model: string): string[] {
    return [
      "-p",
      prompt,
      "--mode",
      this.cfg.agentMode,
      "--model",
      model,
      "--trust",
      "--workspace",
      this.cfg.workspace,
    ]
  }

  private asstText(evt: AgentEvt): string {
    const blocks = evt.message?.content ?? []
    return blocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text ?? "")
      .join("")
  }

  private async run(args: string[], signal?: AbortSignal): Promise<string> {
    const proc = this.spawn(args, signal)
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const code = await proc.exited
    if (code !== 0) {
      throw new Error(stderr.trim() || `agent exited ${code}`)
    }
    return stdout
  }

  private async spawnLines(
    args: string[],
    signal: AbortSignal,
    onLine: (line: string) => void,
  ): Promise<void> {
    const proc = this.spawn(args, signal)
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buf = ""

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split("\n")
      buf = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed) onLine(trimmed)
      }
    }
    if (buf.trim()) onLine(buf.trim())

    const code = await proc.exited
    if (code !== 0) {
      const stderr = await new Response(proc.stderr).text()
      throw new Error(stderr.trim() || `agent exited ${code}`)
    }
  }

  private spawn(args: string[], signal?: AbortSignal) {
    const proc = Bun.spawn([this.cfg.agentBin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      cwd: this.cfg.workspace,
    })
    if (signal) {
      const onAbort = () => proc.kill()
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    return proc
  }
}
