import type { AgentRes, ChatMsg, Usage } from "./types"

/** OpenAI 客户端常把 content 做成多段 text block, 这里压成单字符串给 CLI. */
export function msgText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const item of content) {
    if (
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "text" &&
      "text" in item &&
      typeof item.text === "string"
    ) {
      parts.push(item.text)
    }
  }
  return parts.join("\n")
}

/** 把完整 messages 拼进一次 --print, 避免依赖 CLI session resume. */
export function buildPrompt(messages: ChatMsg[]): string {
  const parts: string[] = []
  for (const msg of messages) {
    const text = msgText(msg.content)
    if (!text) continue
    parts.push(`${msg.role}: ${text}`)
  }
  if (parts.length === 0) {
    throw new Error("messages is required")
  }
  return parts.join("\n\n")
}

export function mapUsage(raw?: Record<string, unknown>): Usage | undefined {
  if (!raw) return undefined
  const prompt = asInt(raw.inputTokens)
  const completion = asInt(raw.outputTokens)
  if (prompt === 0 && completion === 0) return undefined
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  }
}

function asInt(v: unknown): number {
  if (typeof v !== "number") {
    throw new Error("usage field is not a number")
  }
  return v
}

export function completionId(): string {
  return `chatcmpl-${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`
}

export function completionBody(
  id: string,
  model: string,
  res: AgentRes,
): Record<string, unknown> {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: res.text },
        finish_reason: "stop",
      },
    ],
    usage: res.usage,
  }
}

export function chunkBody(
  id: string,
  model: string,
  delta: string,
  done: boolean,
): Record<string, unknown> {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta: done ? {} : { content: delta },
        finish_reason: done ? "stop" : null,
      },
    ],
  }
}

export function errBody(message: string, type = "invalid_request_error") {
  return { error: { message, type, param: null, code: null } }
}
