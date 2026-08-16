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

export type AgentRes = {
  text: string
  sessionId: string
  usage?: Usage
}
