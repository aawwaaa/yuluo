import { ChatCompletionTool } from "openai/resources";
import { AgentSession } from "./agent";
import { ServerApp } from "./app";

export interface ServiceProvider {
  defaultProps(): ProviderProps
  register(manager: ProviderManager, id: string): void
  id: string
  completion(session: AgentSession): AbortController
}

export type StreamToken = 
  | { type: "think" | "content" | "tool", content: string }

export type AcceptableMessages = any
export type ProviderProps = {
  model: string,
  temperature: number
  thinking: { type: "enabled" | "disabled" },
  reasoning_effort: "low" | "high" | "max",
  max_tokens?: number,

  tools?: Array<ChatCompletionTool>
  tool_choice?: "none" | "auto" | "required" | {type: "function", function: {name: string}}
  stop?: string[]
}
export type FinishReason = "stop" | "length" | "content_filter" | "tool_calls" | "insufficient_system_resource"

export class ProviderManager {
  app: ServerApp

  providers: Map<string, ServiceProvider> = new Map()
  
  constructor(app: ServerApp) {
    this.app = app
  }

  of(id: string) {
    if (!this.providers.has(id)) throw new Error("Invalid provider: " + id)
    return this.providers.get(id)!
  }

  register(id: string, provider: ServiceProvider) {
    provider.register(this, id)
    this.providers.set(id, provider)
    return provider
  }
}