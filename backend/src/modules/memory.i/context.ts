import { Instance } from "../../core/inst";
import { AssistantMessage } from "../../core/provider";
import { ASMContext } from "../context.as/context";

export function extractContext(inst: Instance) {
  const ctx = inst.agent.primary(ASMContext)

  const output: string[] = []

  const user = ctx.last("user")
  if (user) {
    const content = user.data.content as string
    const extract = content.match(/>([\s\S]*)</)
    output.push(extract?.[1].trim() ?? content)
    output.push("")
  }

  for (const message of ctx.since(user)) {
    if (message.data.role != "assistant") continue
    const msg = message.data as AssistantMessage
    if (inst.agent.stop == null) output.push(msg.content as string)
    for (const tool of msg.tool_calls ?? []) {
      try {
        const strs = []
        for (const match of tool.function.arguments.matchAll(/:\s*("(?:[^"\\]|\\.)*")/g)) {
          try {
            strs.push(JSON.parse(match[1]))
          } catch (e) {
            strs.push(match[1])
          }
        }
        if (tool.function.name == inst.manager.toolSay) output.push(...strs)
        if (tool.function.name == inst.manager.toolInner) output.push(...strs)
      } catch (e) {}
    }
  }

  return output.join("\n")
}