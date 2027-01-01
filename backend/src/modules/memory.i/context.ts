import { contentObjectStringForm, ContextMessageModelOutput, ContextMessageOutput, ContextMessageToolCall, ContextMessageUser } from "../../core/agent/message/message";
import { Instance } from "../../core/inst";

export function extractContext(inst: Instance) {
  const output: string[] = []

  const user = inst.agent.last(ContextMessageUser)
  if (user) {
    const content = contentObjectStringForm(user.content)
    const extract = content.match(/>([\s\S]*)</)
    output.push(extract?.[1].trim() ?? content)
    output.push("")
  }

  for (const message of inst.agent.since(user)) {
    if (!(message instanceof ContextMessageOutput)) continue
    if (message instanceof ContextMessageModelOutput)
      if (inst.agent.stop == null) output.push(contentObjectStringForm(message.content))
    if (message instanceof ContextMessageToolCall)
      try {
        const strs = []
        for (const match of message.tool.args.matchAll(/:\s*("(?:[^"\\]|\\.)*")/g)) {
          try {
            strs.push(JSON.parse(match[1]))
          } catch (e) {
            strs.push(match[1])
          }
        }
        if (message.tool.name == inst.manager.toolSay) output.push(...strs)
        if (message.tool.name == inst.manager.toolInner) output.push(...strs)
      } catch (e) {}
  }

  return output.join("\n")
}