import { createHash } from "node:crypto"
import { gunzipSync, gzipSync } from "node:zlib"
import { v4 as uuidv4 } from "uuid"
import { msgText } from "../openai"
import { $root } from "../proto/root"
import type { ChatMsg } from "../types"
import { checksumFromToken } from "./checksum"

/** Connect envelope: [flag:1][len:4 BE][payload], flag bit0 = gzip. */
export function encodeCursorBody(messages: ChatMsg[], model: string): Buffer {
  const instruction = messages
    .filter((m) => m.role === "system")
    .map((m) => msgText(m.content))
    .filter(Boolean)
    .join("\n")

  const formatted = messages
    .filter((m) => m.role !== "system")
    .map((m) => {
      const role = m.role === "user" ? 1 : 2
      const messageId = uuidv4()
      return {
        content: msgText(m.content),
        role,
        messageId,
        ...(m.role === "user" ? { chatModeEnum: 1 } : {}),
      }
    })

  const body = {
    request: {
      messages: formatted,
      unknown2: 1,
      instruction: { instruction },
      unknown4: 1,
      model: { name: model, empty: "" },
      webTool: "",
      unknown13: 1,
      cursorSetting: {
        name: "cursor\\aisettings",
        unknown3: "",
        unknown6: { unknwon1: "", unknown2: "" },
        unknown8: 1,
        unknown9: 1,
      },
      unknown19: 1,
      conversationId: uuidv4(),
      metadata: {
        os: process.platform,
        arch: process.arch,
        version: "10.0.0",
        path: process.execPath,
        timestamp: new Date().toISOString(),
      },
      messageIds: formatted.map((m) => ({
        role: m.role,
        messageId: m.messageId,
      })),
      largeContext: 0,
      unknown38: 0,
    },
  }

  const err = $root.StreamUnifiedChatWithToolsRequest.verify(body)
  if (err) throw new Error(err)
  const inst = $root.StreamUnifiedChatWithToolsRequest.create(body)
  let payload = Buffer.from(
    $root.StreamUnifiedChatWithToolsRequest.encode(inst).finish(),
  )
  let flag = 0x00
  if (formatted.length >= 3) {
    payload = gzipSync(payload)
    flag = 0x01
  }
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length, 0)
  return Buffer.concat([Buffer.from([flag]), len, payload])
}

export type DecodedChunk = {
  text: string
  thinking: string
  error?: string
}

/** 解析 Connect 流式帧 → 文本增量. */
export function decodeCursorChunk(chunk: Uint8Array): DecodedChunk {
  const texts: string[] = []
  const thoughts: string[] = []
  let error: string | undefined
  const buf = Buffer.from(chunk)
  let i = 0
  while (i + 5 <= buf.length) {
    const flag = buf[i]
    const dataLen = buf.readUInt32BE(i + 1)
    const start = i + 5
    const end = start + dataLen
    if (end > buf.length) break
    const data = buf.subarray(start, end)
    i = end

    if (flag === 0 || flag === 1) {
      try {
        const raw = flag === 0 ? data : gunzipSync(data)
        const resp = $root.StreamUnifiedChatWithToolsResponse.decode(raw)
        if (resp.thinking?.content) thoughts.push(resp.thinking.content)
        if (resp.message?.thinking?.content) {
          thoughts.push(resp.message.thinking.content)
        }
        if (resp.text) texts.push(resp.text)
        if (resp.message?.content) texts.push(resp.message.content)
      } catch {
        // 半包/未知帧忽略
      }
      continue
    }

    if (flag === 2 || flag === 3) {
      try {
        const raw = flag === 2 ? data : gunzipSync(data)
        const msg = JSON.parse(raw.toString("utf8")) as {
          error?: { message?: string; details?: unknown }
        }
        if (msg?.error) {
          error = formatUpstreamError(msg)
        }
      } catch {
        // ignore
      }
    }
  }
  return { text: texts.join(""), thinking: thoughts.join(""), error }
}

function formatUpstreamError(msg: {
  error?: { message?: string; details?: unknown }
}): string {
  try {
    const details = msg.error?.details
    if (Array.isArray(details)) {
      for (const d of details) {
        const detail = (d as { debug?: { details?: { detail?: string } } })
          ?.debug?.details?.detail
        if (detail) return detail
      }
    }
  } catch {
    // fallthrough
  }
  return msg.error?.message || JSON.stringify(msg)
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}

export { checksumFromToken }
