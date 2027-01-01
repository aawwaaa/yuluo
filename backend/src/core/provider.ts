import { ChatCompletionTool } from "openai/resources";
import { AgentSession } from "./agent/agent";
import { ServerApp } from "./app";

export interface ServiceProvider {
  defaultProps(): ProviderProps
  register(manager: ProviderManager, id: string): void
  id: string
  /**
   * 启动一次 completion。
   * 返回 [用于中止请求的 controller, 完成结果的 promise]。
   * 流式 token 仍然通过 session.providerStreamToken 推送；
   * promise 只负责给出最终消息与 finish_reason，落库与状态流转交给 session。
   */
  completion(session: AgentSession): [AbortController, Promise<ProviderCompletion>]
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

// ─────────────────────────────────────────────
// 内容块（Content Part）——多模态输入时使用
// ─────────────────────────────────────────────

export interface TextContentPart {
  type: 'text';
  text: string;
}

export interface ImageUrlContentPart {
  type: 'image_url';
  image_url: {
    url: string; // http(s) URL 或 base64 data URL，最长 8192 字符
    detail?: 'low' | 'high' | 'auto';
  };
}

export interface FileContentPart {
  type: 'file';
  file_data?: string; // base64 编码的数据 URL
  filename?: string;  // 仅与 file_data 一起使用
}

export type ContentPart = TextContentPart | ImageUrlContentPart | FileContentPart;

// ─────────────────────────────────────────────
// 各角色消息
// ─────────────────────────────────────────────

export interface SystemMessage {
  role: 'system';
  content: string;
  name?: string;
}

export interface UserMessage {
  role: 'user';
  content: string | ContentPart[];
  name?: string;
}

export interface AssistantMessage {
  role: 'assistant';
  content: string | null;
  name?: string;
  reasoning_content?: string | null;
  prefix?: boolean;
  // 响应中出现的 tool_calls（请求中通常不需要手动构造，除非做多轮工具调用续写）
  tool_calls?: ToolCall[];
  refusal: string | null;
}

export interface ToolMessage {
  role: 'tool';
  content: string | ContentPart[];
  tool_call_id: string;
}

// ─────────────────────────────────────────────
// 工具调用（Tool Call）
// ─────────────────────────────────────────────

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string; // JSON 字符串
  };
}

// ─────────────────────────────────────────────
// 最终联合类型
// ─────────────────────────────────────────────

export type ProviderMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolMessage;

/** 一次 completion 的最终结果 */
export type ProviderCompletion = {
  finish_reason: FinishReason
  message: ProviderMessage
}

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