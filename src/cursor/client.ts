import { Agent, fetch as undiciFetch } from "undici"
import { v4 as uuidv4, v5 as uuidv5 } from "uuid"
import type { AuthStore } from "../auth"
import type { AppCfg } from "../config"
import { msgText } from "../openai"
import { $root } from "../proto/root"
import type { ChatMsg, ModelItem } from "../types"
import { agentRunStream } from "./agent-run"
import { checksumFromToken, sha256Hex } from "./encode"

const h2 = new Agent({ allowH2: true, connect: { rejectUnauthorized: true } })

export type StreamDelta = {
  text: string
  thinking: string
}

/** 直连 Cursor Agent ConnectRPC (Run BiDi), 不再 spawn cursor-agent. */
export class CursorClient {
  constructor(
    private readonly cfg: AppCfg,
    private readonly auth: AuthStore,
  ) {}

  async status(): Promise<{ ok: boolean; detail: string }> {
    try {
      const models = await this.listModels()
      return { ok: true, detail: `upstream ok, models=${models.length}` }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, detail: msg }
    }
  }

  async listModels(): Promise<ModelItem[]> {
    // why: AiService/AvailableModels 名字与 Agent CLI 不完全一致; Agent GetUsableModels 更准但 Bun H2 大包易 FRAME_SIZE_ERROR, 先走 undici H2
    const tokens = await this.auth.ensure()
    const token = stripUserPrefix(tokens.accessToken)
    const requestId = uuidv4()
    const res = await undiciFetch(
      `${this.cfg.cursorApi}/agent.v1.AgentService/GetUsableModels`,
      {
        method: "POST",
        dispatcher: h2,
        headers: {
          authorization: `Bearer ${token}`,
          "connect-protocol-version": "1",
          "content-type": "application/proto",
          "user-agent": "connect-es/1.6.1",
          "x-amzn-trace-id": `Root=${requestId}`,
          "x-client-key": sha256Hex(token),
          "x-cursor-checksum": checksumFromToken(token, this.cfg.machineId),
          "x-cursor-client-version": cliVersion(this.cfg.clientVersion),
          "x-cursor-client-type": "cli",
          "x-cursor-client-os": mapOs(process.platform),
          "x-cursor-client-arch": mapArch(process.arch),
          "x-cursor-client-device-type": "desktop",
          "x-cursor-config-version": uuidv4(),
          "x-cursor-timezone": this.cfg.timezone,
          "x-ghost-mode": "true",
          "x-request-id": requestId,
          "x-session-id": uuidv5(token, uuidv5.DNS),
          Host: new URL(this.cfg.cursorApi).host,
        },
        body: Buffer.alloc(0),
      },
    )
    const buf = Buffer.from(await res.arrayBuffer())
    if (!res.ok) {
      // fallback AiService
      return this.listModelsLegacy()
    }
    return parseUsableModels(buf)
  }

  private async listModelsLegacy(): Promise<ModelItem[]> {
    const tokens = await this.auth.ensure()
    const token = stripUserPrefix(tokens.accessToken)
    const requestId = uuidv4()
    const res = await undiciFetch(
      `${this.cfg.cursorApi}/aiserver.v1.AiService/AvailableModels`,
      {
        method: "POST",
        dispatcher: h2,
        headers: {
          authorization: `Bearer ${token}`,
          "connect-protocol-version": "1",
          "content-type": "application/proto",
          "user-agent": "connect-es/1.6.1",
          "x-client-key": sha256Hex(token),
          "x-cursor-checksum": checksumFromToken(token, this.cfg.machineId),
          "x-cursor-client-version": cliVersion(this.cfg.clientVersion),
          "x-cursor-client-type": "cli",
          "x-ghost-mode": "true",
          "x-request-id": requestId,
          "x-session-id": uuidv5(token, uuidv5.DNS),
          Host: new URL(this.cfg.cursorApi).host,
        },
        body: Buffer.alloc(0),
      },
    )
    const buf = new Uint8Array(await res.arrayBuffer())
    if (!res.ok) {
      throw new Error(`models ${res.status}`)
    }
    const decoded = $root.AvailableModelsResponse.decode(buf)
    const created = Math.floor(Date.now() / 1000)
    return (decoded.models ?? [])
      .map((m) => m.name?.trim())
      .filter((name): name is string => Boolean(name))
      .map((id) => ({
        id,
        object: "model" as const,
        created,
        owned_by: "cursor",
      }))
  }

  async chatOnce(
    messages: ChatMsg[],
    model: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; thinking: string }> {
    let text = ""
    let thinking = ""
    await this.chatStream(messages, model, signal, (d) => {
      text += d.text
      thinking += d.thinking
    })
    return { text, thinking }
  }

  async chatStream(
    messages: ChatMsg[],
    model: string,
    signal: AbortSignal | undefined,
    onDelta: (d: StreamDelta) => void,
  ): Promise<void> {
    const prompt = buildAgentPrompt(messages)
    let tokens = await this.auth.ensure()
    try {
      await agentRunStream(
        this.cfg,
        tokens.accessToken,
        prompt,
        model,
        signal,
        onDelta,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes("401") && !msg.includes("unauth")) throw err
      tokens = await this.auth.forceRefresh()
      await agentRunStream(
        this.cfg,
        tokens.accessToken,
        prompt,
        model,
        signal,
        onDelta,
      )
    }
  }
}

function buildAgentPrompt(messages: ChatMsg[]): string {
  const parts: string[] = []
  for (const m of messages) {
    const text = msgText(m.content)
    if (!text) continue
    parts.push(`${m.role}: ${text}`)
  }
  if (parts.length === 0) throw new Error("messages is required")
  return parts.join("\n\n")
}

/** GetUsableModels: 从 protobuf 字节里提取模型 slug (field 风格的 ascii). */
function parseUsableModels(buf: Buffer): ModelItem[] {
  const created = Math.floor(Date.now() / 1000)
  const ids = new Set<string>()
  let i = 0
  while (i < buf.length) {
    // length-delimited string: tag(field<<3|2) + varint len + utf8
    // 粗扫所有可读串
    if (buf[i] >= 0x20 && buf[i] < 0x7f) {
      let j = i
      while (j < buf.length && buf[j] >= 0x20 && buf[j] < 0x7f) j++
      const s = buf.subarray(i, j).toString("utf8")
      if (isModelSlug(s)) ids.add(s)
      i = j
      continue
    }
    i++
  }
  return [...ids].sort().map((id) => ({
    id,
    object: "model" as const,
    created,
    owned_by: "cursor",
  }))
}

function isModelSlug(s: string): boolean {
  if (s.length < 3 || s.length > 64) return false
  if (s === "auto" || s === "default") return true
  // 排除 protobuf 碎片 (composer-2-58 / grok-4.5-high8)
  if (/\d{2,}$/.test(s) && !/-fast$|-high$|-low$|-medium$|-xhigh$/.test(s)) {
    return false
  }
  return /^(gpt|claude|gemini|composer|cursor|kimi|glm)-[a-z0-9._-]+$/i.test(s)
}

function cliVersion(v: string): string {
  return v.startsWith("cli-") ? v : `cli-${v}`
}

function stripUserPrefix(token: string): string {
  if (token.includes("%3A%3A")) return token.split("%3A%3A")[1] ?? token
  if (token.includes("::")) return token.split("::")[1] ?? token
  return token
}

function mapOs(platform: string): string {
  if (platform === "win32") return "win32"
  if (platform === "darwin") return "darwin"
  return "linux"
}

function mapArch(arch: string): string {
  if (arch === "x64" || arch === "x86_64") return "x64"
  if (arch === "arm64" || arch === "aarch64") return "arm64"
  return arch
}
