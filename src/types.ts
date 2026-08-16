export type ChatMsg = {
  role: string
  content: unknown
}

export type ChatReq = {
  model?: string
  messages: ChatMsg[]
  stream?: boolean
}

export type ModelItem = {
  id: string
  object: "model"
  created: number
  owned_by: string
}

export type Usage = {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

export type AgentEvt = {
  type?: string
  subtype?: string
  result?: string
  is_error?: boolean
  session_id?: string
  text?: string
  usage?: Record<string, unknown>
  message?: {
    role?: string
    content?: Array<{ type?: string; text?: string }>
  }
}

export type AgentRes = {
  text: string
  sessionId: string
  usage?: Usage
}
