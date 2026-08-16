import { parseFields } from "./pb"
import type { ModelItem } from "../types"

export type ModelInfo = {
  id: string
  displayId: string
  aliases: string[]
}

/** 解析 GetUsableModelsResponse: repeated ModelDetails models = 1. */
export function parseUsableModels(buf: Buffer): ModelInfo[] {
  const root = parseFields(buf)
  const out: ModelInfo[] = []
  for (const f of root.get(1) ?? []) {
    if (!Buffer.isBuffer(f.value)) continue
    const m = parseFields(f.value)
    const id = strField(m, 1)
    if (!id) continue
    out.push({
      id,
      displayId: strField(m, 3) || id,
      aliases: strFields(m, 6),
    })
  }
  return out
}

export function toModelItems(models: ModelInfo[]): ModelItem[] {
  const created = Math.floor(Date.now() / 1000)
  // 列表暴露 model_id + aliases, 客户端随便传哪个都能 resolve
  const ids = new Set<string>()
  for (const m of models) {
    ids.add(m.id)
    for (const a of m.aliases) ids.add(a)
  }
  return [...ids].sort().map((id) => ({
    id,
    object: "model" as const,
    created,
    owned_by: "cursor",
  }))
}

/**
 * 把客户端 model 解析成 Agent Run 用的 model_id.
 * 支持 alias (auto→default) 与常见 IDE 短名.
 */
export function resolveModelId(
  raw: string,
  catalog: ModelInfo[],
): { id: string; matched: boolean } {
  const input = raw.trim()
  if (!input) return { id: "default", matched: true }

  const byId = new Map<string, string>()
  for (const m of catalog) {
    byId.set(m.id.toLowerCase(), m.id)
    byId.set(m.displayId.toLowerCase(), m.id)
    for (const a of m.aliases) byId.set(a.toLowerCase(), m.id)
  }

  const hit = byId.get(input.toLowerCase())
  if (hit) return { id: hit, matched: true }

  // 常见 OpenAI/旧代理短名兜底
  const fallback: Record<string, string> = {
    "gpt-4o": "gpt-5.2",
    "gpt-4": "gpt-5.2",
    "gpt-4-turbo": "gpt-5.2",
    "claude-3.5-sonnet": "claude-4-sonnet",
    "claude-3-5-sonnet": "claude-4-sonnet",
    "claude-sonnet-4": "claude-4-sonnet",
    "claude-sonnet-4-6": "claude-4.5-sonnet-thinking",
    "claude-4.6-sonnet": "claude-4.5-sonnet-thinking",
    "grok-4.6": "cursor-grok-4.6-high",
    "grok-4": "cursor-grok-4.6-high",
  }
  const fb = fallback[input.toLowerCase()]
  if (fb && byId.has(fb.toLowerCase())) {
    return { id: byId.get(fb.toLowerCase())!, matched: true }
  }
  if (fb) return { id: fb, matched: false }

  return { id: input, matched: false }
}

function strField(
  fields: Map<number, { wt: number; value: number | Buffer }[]>,
  num: number,
): string {
  for (const f of fields.get(num) ?? []) {
    if (Buffer.isBuffer(f.value)) return f.value.toString("utf8")
  }
  return ""
}

function strFields(
  fields: Map<number, { wt: number; value: number | Buffer }[]>,
  num: number,
): string[] {
  const out: string[] = []
  for (const f of fields.get(num) ?? []) {
    if (Buffer.isBuffer(f.value)) out.push(f.value.toString("utf8"))
  }
  return out
}
