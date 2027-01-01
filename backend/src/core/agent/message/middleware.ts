import { ContentObject } from "protocol";
import { AssistantMessage, ContentPart, FinishReason, ProviderMessage, ProviderProps } from "../../provider";
import { contentObjectStringForm, contentObject, ContextMessage, ContextMessageInstruct, ContextMessageModelOutput, ContextMessageModuleInput, ContextMessageToolCall, ContextMessageUser, flattenContentObject } from "./message";
import { ResResolver } from "../../resource/resource";

export interface MessageMiddleware {
  toProviderMessage(context: ContextMessage[], props: ProviderProps): [ProviderMessage[], ProviderProps]
  parseProviderMessage(msgs: ProviderMessage[], reason: FinishReason): [ContextMessage[], FinishReason]
}

export class DefaultMessageMiddleware implements MessageMiddleware {
  constructor(public resResolver: ResResolver) {}

  toProviderMessage(context: ContextMessage[], props: ProviderProps): [ProviderMessage[], ProviderProps] {
    const out: ProviderMessage[] = []
    let lastAssistant: AssistantMessage | null = null
    for (const msg of context) {
      if (msg instanceof ContextMessageInstruct) out.push(DefaultMessageMiddleware.shape(msg, {
        role: "system",
        content: contentObjectStringForm(msg.content),
        name: msg.rolename
      }))
      else if (msg instanceof ContextMessageModuleInput) out.push(DefaultMessageMiddleware.shape(msg, {
        role: "user",
        name: msg.rolename,
        content: DefaultMessageMiddleware.toContentPart(
          DefaultMessageMiddleware.wrapWithSystemReminder(msg.content),
          this.resResolver
        )
      }))
      else if (msg instanceof ContextMessageUser) out.push(DefaultMessageMiddleware.shape(msg, {
        role: "user",
        name: msg.rolename,
        content: DefaultMessageMiddleware.toContentPart(msg.content, this.resResolver)
      }))
      else if (msg instanceof ContextMessageModelOutput) {
        out.push(lastAssistant = DefaultMessageMiddleware.shape(msg, {
          role: "assistant",
          name: msg.rolename,
          content: contentObjectStringForm(msg.content),
          refusal: msg.refusal,
          tool_calls: [],
          prefix: msg.prefix && msg == context[context.length - 1],
          reasoning_content: msg.reasoningContent,
        }))
      }
      else if (msg instanceof ContextMessageToolCall) {
        if (!lastAssistant) throw new Error("Missing assistant message before tool_call.")
        lastAssistant.tool_calls!.push({
          id: msg.id,
          type: msg.tool.type,
          function: {
            name: msg.tool.name,
            arguments: msg.tool.args
          }
        })
        if (msg.state == "finish") {
          out.push({
            role: "tool",
            tool_call_id: msg.id,
            content: DefaultMessageMiddleware.toContentPart(msg.content, this.resResolver)
          })
        }
      }
    }
    for (const m of out) {
      if (m.role == "assistant" && m.tool_calls?.length == 0) delete m.tool_calls
    }
    return [out, props]
  }

  parseProviderMessage(msgs: ProviderMessage[], reason: FinishReason): [ContextMessage[], FinishReason] {
    const out = [[], reason] as [ContextMessage[], FinishReason]
    const tools: Record<string, ContextMessageToolCall> = {}
    for (const msg of msgs) {
      if (msg.role == "system") {
        out[0].push(new ContextMessageInstruct().with({
          content: DefaultMessageMiddleware.parseContent(msg.content),
          rolename: msg.name,
          providerMeta: DefaultMessageMiddleware.collectProviderMeta(msg, ["role", "content", "name"])
        }))
      }else if (msg.role == "assistant") {
        out[0].push(new ContextMessageModelOutput().with({
          content: DefaultMessageMiddleware.parseContent(msg.content),
          reasoningContent: msg.reasoning_content ?? null,
          rolename: msg.name,
          refusal: msg.refusal,
          providerMeta: DefaultMessageMiddleware.collectProviderMeta(msg,
            ["role", "content", "reasoning_content", "name", "refusal", "tool_calls"])
        }))
        for (const tool of msg.tool_calls ?? []) {
          out[0].push(tools[tool.id] = new ContextMessageToolCall(tool.id, {
            type: tool.type,
            name: tool.function.name,
            args: tool.function.arguments
          }))
        }
      }else if (msg.role == "user") {
        out[0].push(new ContextMessageUser().with({
          content: DefaultMessageMiddleware.parseContent(msg.content),
          rolename: msg.name,
          providerMeta: DefaultMessageMiddleware.collectProviderMeta(msg, ["role", "content", "name"])
        }))
      }else if (msg.role == "tool") {
        if (!tools[msg.tool_call_id]) throw new Error("Missing assistant message tool_call: " + msg.tool_call_id)
        tools[msg.tool_call_id].with({
          content: DefaultMessageMiddleware.parseContent(msg.content),
          state: "finish"
        })
      }
    }
    return out
  }

  static collectProviderMeta(msg: any, except: string[]): {order: string[], extra: Record<string, any>} {
    return {
      order: Object.keys(msg),
      extra: Object.fromEntries(Object.entries(msg).filter(([k, _]) => !except.includes(k)))
    }
  }

  static shape<T>(msg: ContextMessage, p: T): T {
    if (!msg.providerMeta) return p
    const o = {} as T
    const d = p as any
    for (const key of msg.providerMeta.order) (o as any)[key] = key in d? d[key]: msg.providerMeta.extra[key]
    return o
  }

  static wrapWithSystemReminder(content: ContentObject): ContentObject {
    return contentObject("<system-reminder>\n",
      content,
      "\n</system-reminder>"
    )
  }

  static toContentPart(content: ContentObject, resResolver: ResResolver): ContentPart[] | string {
    if (content.type == "text") return content.content
    if (content.type == "array") {
      return flattenContentObject(content).map(a => {
        const part = DefaultMessageMiddleware.toContentPart(a, resResolver)
        return Array.isArray(part) ? part : [{ type: "text", text: part } as ContentPart]
      }).flat()
    }
    if (content.type == "external") {
      if (content.subtype == "file") {
        return [(content.res? {
          type: "file",
          filename: content.name,
          file_data: resResolver(content.res, "file")
        }: {
          type: "file",
          filename: content.name,
          file_id: content.ref
        }) as ContentPart]
      }
      if (content.subtype == "image") {
        return [{
          type: "image_url",
          image_url: { url: content.res? resResolver(content.res, "image"): content.ref }
        } as ContentPart]
      }
    }
    if (content.type == "empty") return []
    return []
  }

  static parseContent(content: ContentPart[] | string | null): ContentObject {
    if (Array.isArray(content)) {
      return {
        type: "array",
        content: content.map(a => a.type == "text"? {
          type: "text",
          content: a.text
        }: a.type == "file"? {
          type: "external",
          subtype: "file",
          name: a.filename ?? "<unknown>",
          icon: null,
          desc: null,
          tags: [],
          ref: (a as any).file_id ?? "<unknown>",
          res: null
        }: a.type == "image_url"? {
          type: "external",
          subtype: "image",
          icon: a.image_url.url,
          name: "",
          desc: null,
          tags: [],
          ref: a.image_url.url,
          res: null
        }: {
          type: "empty"
        } as ContentObject)
      }
    }
    if (content == null) return {type: "empty"}
    return {
      type: "text",
      content
    }
  }
}