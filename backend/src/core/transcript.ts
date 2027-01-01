import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentSession } from "./agent/agent";
import { Instance } from "./inst";
import { contentObjectStringForm, ContextMessage } from "./agent/message/message";
import { ContentObject } from "protocol";

const TRANSCRIPT_DIR = join(__dirname, "../../transcript/")

const templateInit = (id: string, session: AgentSession) => `# TRANSCRIPT: ${id}
* 创建时间: ${new Date().toLocaleString()}

#### 基础信息
- Provider: ${session.provider.id}
- Props: ${JSON.stringify(session.props)}
- Tools: ${JSON.stringify(session.tools)}

#### 正文

`

export function transcript(session: AgentSession, message: ContextMessage) {
  const id = session.id
  const path = join(TRANSCRIPT_DIR, id + ".md")

  if (!existsSync(path)) {
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, templateInit(id, session))
  }

  appendFileSync(path, JSON.stringify(message.object()))
}

export function transcriptInstance(instance: Instance, message: {role: string, content: ContentObject | string}) {
  const path = join(TRANSCRIPT_DIR, "inst/" + instance.id + "/inst.md")

  if (!existsSync(path)) {
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, "Transcript for " + instance.id + "\n")
  }

  appendFileSync(path, "[" + new Date().toLocaleString() + "] [" + message.role + "] " + contentObjectStringForm(message.content) + "\n")
}