import { Agent, fetch as undiciFetch } from "undici"
import { v4 as uuidv4, v5 as uuidv5 } from "uuid"
import type { AuthStore } from "../auth"
import type { AppCfg } from "../config"
import { msgText } from "../openai"
import type { ChatMsg, ModelItem } from "../types"
import { agentRunStream } from "./agent-run"
import { checksumFromToken, sha256Hex } from "./encode"
import {
  parseUsableModels,
  resolveModelId,
  toModelItems,
  type ModelInfo,
} from "./models"

const h2 = new Agent({ allowH2: true, connect: { rejectUnauthorized: true } })

export type StreamDelta = {
  text: string
  thinking: string
}

/** 直连 Cursor Agent ConnectRPC (Run BiDi), 不再 spawn cursor-agent. */
export class CursorClient {
  private catalog: ModelInfo[] | null = null
  private catalogAt = 0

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
    const catalog = await this.loadCatalog()
    return toModelItems(catalog)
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
    const catalog = await this.loadCatalog()
    const resolved = resolveModelId(model || this.cfg.defaultModel, catalog)
    if (!resolved.matched) {
      const sample = catalog
        .slice(0, 8)
        .map((m) => m.id)
        .join(", ")
      throw new Error(
        `unknown model "${model}" (resolved "${resolved.id}"). use /v1/models, e.g. ${sample}`,
      )
    }

    const prompt = buildAgentPrompt(messages)
    let tokens = await this.auth.ensure()
    try {
      await agentRunStream(
        this.cfg,
        tokens.accessToken,
        prompt,
        resolved.id,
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
        resolved.id,
        signal,
        onDelta,
      )
    }
  }

  private async loadCatalog(): Promise<ModelInfo[]> {
    const now = Date.now()
    if (this.catalog && now - this.catalogAt < 5 * 60 * 1000) {
      return this.catalog
    }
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
          "x-ghost-mode": "false",
          "x-request-id": requestId,
          "x-session-id": uuidv5(token, uuidv5.DNS),
          Host: new URL(this.cfg.cursorApi).host,
        },
        body: Buffer.alloc(0),
      },
    )
    const buf = Buffer.from(await res.arrayBuffer())
    if (!res.ok) {
      throw new Error(`GetUsableModels ${res.status}: ${buf.toString("utf8").slice(0, 200)}`)
    }
    const catalog = parseUsableModels(buf)
    if (catalog.length === 0) {
      throw new Error("GetUsableModels returned empty catalog")
    }
    this.catalog = catalog
    this.catalogAt = now
    return catalog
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
