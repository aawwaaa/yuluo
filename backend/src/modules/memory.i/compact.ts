import { ServerApp } from "../../core/app"
import { InstanceAgentSessionFork } from "../../core/inst"
import { loadPrompt } from "../../core/prompt"
import { datetimeidpath } from "../../core/util"
import { AgentJobFactory, InstanceForkWithToolsOutputCaptureJob } from "../../util/job"
import { IMEmotion } from "../emotion.i/emotion"
import { IMMemory } from "./memory"

export type CompactJob = InstanceForkWithToolsOutputCaptureJob<IMCompactAS, {
  id: string
}, [IMMemory], void>

export function imMemoryRegisterCompact(app: ServerApp): AgentJobFactory<CompactJob> {
  const compactCons = app.agent.register("compact_as", IMCompactAS)

  return new AgentJobFactory(InstanceForkWithToolsOutputCaptureJob, {
    manager: app.agent,
    cons: compactCons,
    namespace: "memory",
    source: "compact",
    post: async (msg, j, m) => {
      await postCompact.call(m, j.data.id, msg)
    },
  })
}

export async function imMemoryCreateCompact(this: IMMemory) {
  if (this.proceedingCompact) return this.proceedingCompact.resume(this)
  const prompt = this.promptCompact.get()
  this.proceedingCompact = IMMemory.jobCompact.create(this.inst.agent, 
    loadPrompt(prompt.template)
      .replace("${maxActives}", this.configData.maxActives.toString())
      .replace("${prompt}", prompt.value),
    "compact", {id: datetimeidpath()})
  this.save()
  return this.proceedingCompact.resume(this)
}

async function postCompact(this: IMMemory, id: string, msg: string) {
  const result = parseCompactMarkdown(msg)

  const reflection = result.integration.find(a => a.src.includes("reflection"))

  if (reflection) {
    result.integration.splice(result.integration.indexOf(reflection), 1)
    reflection.src = [id]
  
    const emotion = this.inst.primary(IMEmotion)
    if (emotion) emotion.update(reflection.emotion)
  }

  // TODO integration

  if (result.actives.length > this.configData.maxActives)
    result.actives.length = this.configData.maxActives
  
  this.actives = result.actives

  this.persist = result.persistMemory
  this.notes = []

  if (this.context?.isClean())
    await this.inst.agent.reset()
  
  this.proceedingCompact = null
  this.save()
}
class IMCompactAS extends InstanceAgentSessionFork {
  type(): string {
    return "compact_as"
  }
}
function parseCompactMarkdown(data: string) {
  const out = {
    integration: [] as {src: string[], abstract: string, emotion: string, detail: string}[],
    actives: [] as string[],
    persistMemory: ""
  }
  let current = ""
  let integrationCurrent = "detail"
  for (const l of data.split("\n")){
    if (l == "```") continue
    if (l == "# Integration"){
      current = "integration"
      continue
    }
    if (l == "# Actives"){
      current = "actives"
      continue
    }
    if (l == "# PersistMemory") {
      current = "persistMemory"
      continue
    }
    if (current == "integration") {
      const c = out.integration[out.integration.length - 1]
      if (l.startsWith("## ")) {
        if (c) {
          c.abstract = c.abstract.trim()
          c.emotion = c.emotion.trim()
          c.detail = c.detail.trim()
        }
        out.integration.push({
          src: l.slice(3).split(",").map(a => a.trim()), abstract: "",
          emotion: "", detail: ""
        })
        integrationCurrent = "detail"
        continue
      }
      if (!c) continue
      if (l.startsWith("### Abstract")) {
        integrationCurrent = "abstract"
        continue
      }
      if (integrationCurrent == "abstract" && l.startsWith("* ")){
        c.emotion = l.slice(2)
        continue
      }
      (c as any)[integrationCurrent] += l + "\n"
    }
    if (current == "actives") {
      const checkpoint = l.startsWith("- ")? l.slice(2): l
      out.actives.push(checkpoint)
      continue
    }
    (out as any)[current] += l + "\n"
  }
  return out
}