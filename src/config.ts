/** 从环境变量读运行时配置, 避免把密钥和路径写进代码. */
export type AppCfg = {
  host: string
  port: number
  authKey: string
  agentBin: string
  agentMode: string
  workspace: string
  defaultModel: string
  reqTimeoutMs: number
}

export function loadCfg(): AppCfg {
  return {
    host: process.env.HOST ?? "0.0.0.0",
    port: Number(process.env.PORT ?? "3010"),
    authKey: process.env.AUTH_KEY ?? "",
    agentBin: process.env.AGENT_BIN ?? "cursor-agent",
    agentMode: process.env.AGENT_MODE ?? "ask",
    workspace: process.env.WORKSPACE ?? "/tmp",
    defaultModel: process.env.DEFAULT_MODEL ?? "cursor-grok-4.6-high",
    reqTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? "300000"),
  }
}
