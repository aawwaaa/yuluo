import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentSession } from "./agent";
import { Instance } from "./inst";

const TRANSCRIPT_DIR = join(__dirname, "../../transcript/")

const templateInit = (id: string, session: AgentSession) => `# TRANSCRIPT: ${id}
* 创建时间: ${new Date().toLocaleString()}

#### 基础信息
- Provider: ${session.provider.id}
- Props: ${JSON.stringify(session.props)}
- Tools: ${JSON.stringify(session.tools)}

#### 正文

`

const templateSystem = (_session: AgentSession, message: any) => `- \`system\` ${message?.name ?? ""}
  * ${new Date().toLocaleString()}
\`\`\`markdown
${message.content}
\`\`\`

---
`
const templateUser = (_session: AgentSession, message: any) => `- \`user\` ${message?.name ?? ""}
  * ${new Date().toLocaleString()}
\`\`\`markdown
${message.content}
\`\`\`

---
`
const templateAssistant = (_session: AgentSession, message: any) => `- \`assistant\` ${message?.name ?? ""}
  * ${new Date().toLocaleString()}
${message.reasoning_content? `\`\`\`markdown
${message.reasoning_content}
\`\`\`
`: ""}
\`\`\`markdown
${message.content}
\`\`\`
`
+ (message.tool_calls? `- 工具调用\n` + message.tool_calls.map((a: any) => `  * ${a.id}
    - ${a.function.name}
    - \`${a.function.arguments}\``): "")
+ `

---
`
const templateTool = (_session: AgentSession, message: any) => `- \`tool\` ${message.tool_call_id}
  * ${new Date().toLocaleString()}
\`\`\`markdown
${message.content}
\`\`\`

---
`

export function transcript(session: AgentSession, message: any) {
  const id = session.id
  const path = join(TRANSCRIPT_DIR, id + ".md")

  if (!existsSync(path)) {
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, templateInit(id, session))
  }

  appendFileSync(path, message.role == "system"? templateSystem(session, message):
    message.role == "user"? templateUser(session, message):
    message.role == "assistant"? templateAssistant(session, message):
    message.role == "tool"? templateTool(session, message):
    "- `unknown`\n  * " + new Date().toLocaleString() + "\n```json\n" + JSON.stringify(message) + "```\n\n---")
}

export function transcriptInstance(instance: Instance, message: {role: string, content: string}) {
  const path = join(TRANSCRIPT_DIR, "inst/" + instance.id + "/inst.md")

  if (!existsSync(path)) {
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, "Transcript for " + instance.id + "\n")
  }

  appendFileSync(path, "[" + new Date().toLocaleString() + "] [" + message.role + "] " + message.content + "\n")
}