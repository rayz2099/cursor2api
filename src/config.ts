import { homedir } from "node:os"
import { join } from "node:path"

/** 从环境变量读运行时配置. */
export type AppCfg = {
  host: string
  port: number
  authKey: string
  authJson: string
  cursorApi: string
  clientVersion: string
  machineId: string
  timezone: string
  defaultModel: string
  reqTimeoutMs: number
  pythonBin: string
}

export function loadCfg(): AppCfg {
  const xdg =
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return {
    host: process.env.HOST ?? "0.0.0.0",
    port: Number(process.env.PORT ?? "3010"),
    authKey: process.env.AUTH_KEY ?? "",
    authJson:
      process.env.AUTH_JSON ?? join(xdg, "cursor", "auth.json"),
    cursorApi: (process.env.CURSOR_API ?? "https://api2.cursor.sh").replace(
      /\/$/,
      "",
    ),
    clientVersion: process.env.CURSOR_CLIENT_VERSION ?? "2026.08.11-e8db854",
    machineId: process.env.CURSOR_MACHINE_ID ?? "",
    timezone:
      process.env.TZ ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      "UTC",
    defaultModel: process.env.DEFAULT_MODEL ?? "cursor-grok-4.6-high",
    reqTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? "300000"),
    pythonBin: process.env.PYTHON_BIN ?? "python3",
  }
}
