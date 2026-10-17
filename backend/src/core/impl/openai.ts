import OpenAI from "openai";
import { AgentSession } from "../agent";
import { ProviderManager, ProviderProps, ServiceProvider } from "../provider";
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

  completion(session: AgentSession): AbortController {
    console.log("Completion begin.")
    const tools = session.providerGetTools()
    const stream = this.client.chat.completions.stream({
      ...session.providerGetProps(),
      tools: tools.map(a => ({type: "function", function: a} as ChatCompletionFunctionTool)), 
      messages: session.providerGetMessages() as any,
    });

    let reasoning_content = "";

    ( async() => {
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
      choice.message.reasoning_content = reasoning_content
      // console.log(result)
      // console.dir(choice.message, { depth: Infinity })

      session.providerMessage(choice?.message, choice?.finish_reason as any)
      console.log("Completion finish.")
    })()

    return stream.controller
  }
  
}