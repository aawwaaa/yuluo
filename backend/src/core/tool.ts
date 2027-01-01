import { JSONSchema } from "openai/lib/jsonschema.js"
import { AgentSession } from "./agent/agent"
import { ContentObject } from "protocol"

export type ToolDescription = {
  name: string,
  description?: string,
  parameters?: JSONSchema,
  strict?: boolean
}

export interface Tool<A, D, R> {
  description(): ToolDescription
  init(session: AgentSession, args: A): D
  resume(session: AgentSession, args: A, data: D): Promise<R>
  result(session: AgentSession, args: A, data: D, ret: R): string | ContentObject
}

export function simpleTool<A>(desc: ToolDescription, func: (session: AgentSession, params: A) => Promise<string>) {
  return {
    description() {
      return desc
    },
    init: () => null,
    resume(session, args, _data) {
      return func(session, args)
    },
    result(_session, _args, _data, ret) {
      return ret
    },
  } as Tool<A, null, string>
}

export class ToolManager {
  tools: Map<string, Tool<any, any, any>> = new Map()

  // could be called multiple times
  register(tool: Tool<any, any, any>) {
    const name = tool.description().name
    this.tools.set(name, tool)
    return name
  }

  get(name: string): Tool<any, any, any> | undefined {
    return this.tools.get(name)
  }
}