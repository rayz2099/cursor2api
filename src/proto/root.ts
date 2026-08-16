import { createRequire } from "node:module"

// why: protobufjs 静态模块是 CJS, Bun/ESM 下用 createRequire 加载
const require = createRequire(import.meta.url)
export const $root = require("./message.js") as {
  StreamUnifiedChatWithToolsRequest: {
    verify: (msg: unknown) => string | null
    create: (msg: unknown) => unknown
    encode: (msg: unknown) => { finish: () => Uint8Array }
  }
  StreamUnifiedChatWithToolsResponse: {
    decode: (buf: Uint8Array) => {
      text?: string
      thinking?: { content?: string }
      message?: { content?: string; thinking?: { content?: string } }
      toolCallV2?: {
        tool?: number
        toolCallId?: string
        name?: string
        rawArgs?: string
      }
      toolCall?: {
        tool?: number
        toolCallId?: string
        name?: string
        arguments?: string
      }
    }
  }
  AvailableModelsResponse: {
    decode: (buf: Uint8Array) => {
      models?: Array<{ name?: string }>
    }
  }
}
