import { AuthStore } from "./auth"
import type { AppCfg } from "./config"
import { CursorClient } from "./cursor/client"
import {
  chunkBody,
  completionBody,
  completionId,
  errBody,
} from "./openai"
import type { ChatMsg, ChatReq } from "./types"

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
}

/** OpenAI 兼容网关: 入站 HTTP, 出站直连 Cursor ConnectRPC. */
export class ApiServer {
  private readonly auth: AuthStore
  private readonly cursor: CursorClient

  constructor(private readonly cfg: AppCfg) {
    this.auth = new AuthStore(cfg)
    this.cursor = new CursorClient(cfg, this.auth)
  }

  fetch = async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS })
    }
    const url = new URL(req.url)
    try {
      if (req.method === "GET" && url.pathname === "/health") {
        return this.health()
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return this.models(req)
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        return this.chat(req)
      }
      return this.json(404, errBody("not found", "invalid_request_error"))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return this.json(500, errBody(msg, "api_error"))
    }
  }

  /** AUTH_KEY 为空即免授权, 方便内网/容器直连. */
  private authorized(req: Request): boolean {
    if (!this.cfg.authKey) return true
    const hdr = req.headers.get("authorization") ?? ""
    const token = hdr.startsWith("Bearer ") ? hdr.slice(7).trim() : ""
    return token === this.cfg.authKey
  }

  private async health(): Promise<Response> {
    const st = await this.cursor.status()
    return this.json(200, {
      status: "ok",
      upstream: st.ok ? "ok" : "error",
      detail: st.detail,
      model: this.cfg.defaultModel,
      mode: "connect-rpc",
    })
  }

  private async models(req: Request): Promise<Response> {
    if (!this.authorized(req)) {
      return this.json(401, errBody("invalid api key"))
    }
    const data = await this.cursor.listModels()
    return this.json(200, { object: "list", data })
  }

  private async chat(req: Request): Promise<Response> {
    if (!this.authorized(req)) {
      return this.json(401, errBody("invalid api key"))
    }
    const body = (await req.json()) as ChatReq
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return this.json(400, errBody("messages is required"))
    }
    const model = body.model || this.cfg.defaultModel
    const messages = normalizeMsgs(body.messages)
    const id = completionId()
    const timeout = AbortSignal.timeout(this.cfg.reqTimeoutMs)
    const signal = req.signal
      ? AbortSignal.any([req.signal, timeout])
      : timeout

    if (!body.stream) {
      const res = await this.cursor.chatOnce(messages, model, signal)
      return this.json(
        200,
        completionBody(id, model, { text: res.text, sessionId: "" }),
      )
    }

    return this.sse(id, model, messages, signal)
  }

  private sse(
    id: string,
    model: string,
    messages: ChatMsg[],
    signal: AbortSignal,
  ): Response {
    const { readable, writable } = new TransformStream<Uint8Array>()
    const writer = writable.getWriter()
    const enc = new TextEncoder()
    // why: 客户端断开后 writable 已 error, 再 write/close 会 TypeError
    let dead = false

    const writeRaw = async (bytes: Uint8Array) => {
      if (dead) return
      try {
        await writer.write(bytes)
      } catch {
        dead = true
      }
    }

    const write = async (payload: unknown) => {
      await writeRaw(enc.encode(`data: ${JSON.stringify(payload)}\n\n`))
    }

    const closeWriter = async () => {
      if (dead) return
      dead = true
      try {
        await writer.close()
      } catch {
        // already closed / errored
      }
    }

    void (async () => {
      try {
        await this.cursor.chatStream(messages, model, signal, (delta) => {
          if (delta.thinking) {
            void write({
              id,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [
                {
                  index: 0,
                  delta: { reasoning: delta.thinking },
                  finish_reason: null,
                },
              ],
            })
          }
          if (delta.text) {
            void write(chunkBody(id, model, delta.text, false))
          }
        })
        await write(chunkBody(id, model, "", true))
        await writeRaw(enc.encode("data: [DONE]\n\n"))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        await write(errBody(msg, "api_error"))
      } finally {
        await closeWriter()
      }
    })()

    return new Response(readable, {
      headers: {
        ...CORS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    })
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { ...CORS, "Content-Type": "application/json" },
    })
  }
}

function normalizeMsgs(messages: ChatMsg[]): ChatMsg[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
  }))
}
