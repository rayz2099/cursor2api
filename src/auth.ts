import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { AppCfg } from "./config"

export type TokenPair = {
  accessToken: string
  refreshToken: string
}

type AuthFile = {
  accessToken?: string
  refreshToken?: string
  apiKey?: string
}

/** 管理 auth.json: 读盘 + exchange_user_api_key 刷新, 与 cursor-agent CLI 文件格式兼容. */
export class AuthStore {
  private tokens: TokenPair | null = null
  private refreshing: Promise<TokenPair> | null = null

  constructor(private readonly cfg: AppCfg) {}

  async ensure(): Promise<TokenPair> {
    if (!this.tokens) {
      this.tokens = await this.load()
    }
    if (this.isExpiring(this.tokens.accessToken)) {
      return this.refresh()
    }
    return this.tokens
  }

  async forceRefresh(): Promise<TokenPair> {
    return this.refresh()
  }

  private async refresh(): Promise<TokenPair> {
    if (this.refreshing) return this.refreshing
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async doRefresh(): Promise<TokenPair> {
    const cur = this.tokens ?? (await this.load())
    const res = await fetch(`${this.cfg.cursorApi}/auth/exchange_user_api_key`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cur.refreshToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`token refresh ${res.status}: ${text.slice(0, 256)}`)
    }
    const body = (await res.json()) as {
      accessToken?: string
      refreshToken?: string
    }
    if (!body.accessToken) {
      throw new Error("token refresh returned empty accessToken")
    }
    const next: TokenPair = {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken || cur.refreshToken,
    }
    this.tokens = next
    await this.persist(next)
    return next
  }

  private async load(): Promise<TokenPair> {
    const raw = await readFile(this.cfg.authJson, "utf8")
    const file = JSON.parse(raw) as AuthFile
    const access = (file.accessToken || file.apiKey || "").trim()
    const refresh = (file.refreshToken || "").trim()
    if (!access) {
      throw new Error(`missing accessToken in ${this.cfg.authJson}`)
    }
    if (!refresh) {
      throw new Error(`missing refreshToken in ${this.cfg.authJson}`)
    }
    return { accessToken: access, refreshToken: refresh }
  }

  private async persist(tokens: TokenPair): Promise<void> {
    try {
      await mkdir(dirname(this.cfg.authJson), { recursive: true })
      await writeFile(
        this.cfg.authJson,
        `${JSON.stringify(
          {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      )
    } catch {
      // 容器里 auth.json 可能只读挂载, 内存态刷新仍可用
    }
  }

  /** JWT exp 前 5 分钟视为即将过期. */
  private isExpiring(accessToken: string): boolean {
    const exp = jwtExp(accessToken)
    if (exp === null) return false
    return exp * 1000 - Date.now() < 5 * 60 * 1000
  }
}

function jwtExp(token: string): number | null {
  const parts = token.split(".")
  if (parts.length < 2) return null
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8")
    const payload = JSON.parse(json) as { exp?: number }
    return typeof payload.exp === "number" ? payload.exp : null
  } catch {
    return null
  }
}
