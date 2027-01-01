import OpenAI from "openai";
import { AgentSession } from "../agent/agent";
import { AssistantMessage, FinishReason, ProviderCompletion, ProviderManager, ProviderProps, ServiceProvider } from "../provider";
import { ClientOptions } from "openai";
import { ChatCompletionChunk, ChatCompletionFunctionTool } from "openai/resources";

export class OpenAIProvider implements ServiceProvider {
  client: OpenAI

  constructor(config: ClientOptions, private props: ProviderProps) {
    this.client = new OpenAI(config)
  }

  defaultProps(): ProviderProps {
    return this.props
  }
  register(_manager: ProviderManager, id: string): void {
    this.id = id
  }
  id: string = "";

  completion(session: AgentSession): [AbortController, Promise<ProviderCompletion>] {
    console.log("Completion begin.")
    const tools = session.providerGetTools()
    const [messages, props] = session.providerGetContext()
    const stream = this.client.chat.completions.stream({
      ...props,
      tools: tools.map(a => ({type: "function", function: a} as ChatCompletionFunctionTool)), 
      messages: messages as any,
    });

    return [stream.controller, this.consume(session, stream)]
  }

  private async consume(
    session: AgentSession,
    stream: ReturnType<OpenAI["chat"]["completions"]["stream"]>
  ): Promise<ProviderCompletion> {
    let reasoning_content = "";
    let current_tool_call_index = -1

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta as ChatCompletionChunk.Choice.Delta & {
        reasoning_content?: string
      }
      if (stream.aborted) break

      if (delta.tool_calls) {
        const e = delta.tool_calls[0]!
        if (e.index != current_tool_call_index) {
          if (current_tool_call_index != -1)
            session.providerStreamToken({type: "tool", content: "\n"})
          current_tool_call_index = e.index
          session.providerStreamToken({type: "tool", content: `[${e.index}] ${e.id} ${e.function?.name}\n`})
        }
        session.providerStreamToken({type: "tool", content: e.function?.arguments ?? ""})
        continue
      }
      if (current_tool_call_index != -1) {
        session.providerStreamToken({type: "tool", content: "\n"})
        current_tool_call_index = -1
      }
      if (delta.reasoning_content && delta.reasoning_content != null) {
        reasoning_content += delta.reasoning_content
        session.providerStreamToken({type: "think", content: delta.reasoning_content})
        continue
      }
      if (delta.content && delta.content != null) {
        session.providerStreamToken({type: "content", content: delta.content})
        continue
      }
    }

    const result = await stream.finalChatCompletion()
    const choice = result.choices[0] as any
    const message = choice.message as AssistantMessage
    message.reasoning_content = reasoning_content
    const finish_reason = (choice.finish_reason
      ?? (message.tool_calls?.length ? "tool_calls" : "stop")) as FinishReason

    console.log(result.usage)
    console.log("Completion finish.")
    return { finish_reason, message }
  }
  
}