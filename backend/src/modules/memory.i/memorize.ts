import { AgentSession } from "../../core/agent/agent";
import { contentObject, ContextMessage, ContextMessageModelOutput } from "../../core/agent/message/message";
import { ServerApp } from "../../core/app";
import { loadPrompt } from "../../core/prompt";
import { ProviderMessage } from "../../core/provider";
import { datetimeidpath } from "../../core/util";
import { InstanceForkOutputCaptureJob, AgentJobFactory } from "../../util/job";
import { IMMemory, Memory } from "./memory";

const KEEP_GATE = 10_000 // tokens(estimated)

export type MemorizeJob = InstanceForkOutputCaptureJob<IMMemorizeAS, {
  checkpoint: string
}, [IMMemory], void>


export function imMemoryRegisterMemorize(app: ServerApp): AgentJobFactory<MemorizeJob> {
  const memorizeCons = app.agent.register("memorize_as", IMMemorizeAS)
  return new AgentJobFactory(InstanceForkOutputCaptureJob, {
    manager: app.agent,
    cons: memorizeCons,
    namespace: "memory",
    source: "memorize",
    post: async (msg, job, m) => {
      await postMemorize.call(m, msg, job)
    }
  })
}

export function imMemoryCreateMemorize(this: IMMemory) {
  const checkpoint = datetimeidpath()
  this.setCheckpoint(checkpoint)
  const prompt = this.promptMemory.get()
  const job = IMMemory.jobMemorize.create(this.inst.agent,
    loadPrompt(prompt.template)
      .replace("${checkpoint}", this.checkpoint)
      .replace("${prompt}", prompt.value),
    void 0,
    {
      checkpoint
    }
  )
  this.proceedingMemorize[job.data.checkpoint] = job
  this.save()
  job.resume(this)
  this.inst.status("memory", "Creating checkpoint " + checkpoint + "...", {
    type: "checkpoint", checkpoint
  })
  return job
}

async function postMemorize(this: IMMemory, msg: string, job: MemorizeJob) {
  const mem = await this.add(job.data.checkpoint, msg as string, true)

  delete this.proceedingMemorize[job.data.checkpoint]
  this.save()

  const total = this.context?.pull() ?? [];

  const cut = mem.keep == "new"? this.checkpoint: mem.keep

  const msgs = this.context?.filter(s => this.context!.after(cut, s)) ?? []

  const strategy = keepStrategy(total, msgs)
  console.log("Strategy: ", strategy)

  switch (strategy) {
    case "reset":
      await this.inst.agent.reset()

      this.inst.agent.appendMessage(new ContextMessageModelOutput().with({
        content: contentObject(formatCompact(mem.compact))
      }))

      break
    case "keep":
      await this.inst.agent.reset()

      this.inst.agent.appendMessage(new ContextMessageModelOutput().with({
        content: contentObject(formatCompact(mem.compact))
      }))

      for (const msg of msgs) this.inst.agent.appendMessage(msg, msg.meta)
      break
    case "no-op":

      this.inst.agent.appendMessage(new ContextMessageModelOutput().with({
        content: contentObject(formatCompact(mem.compact))
      }))

      break
  }

  this.inst.statusClear()

  this.inst.agent.triggerSave()
}

class IMMemorizeAS extends AgentSession {
  type(): string {
    return "memorize_as"
  }
}

export function parseMemoryMarkdown(checkpoint: string, data: string): Memory {
  const out = {
    checkpoint,
    created: Date.now(),
    abstract: "",
    emotion: "",
    detail: "",
    keep: "",
    compact: ""
  }

  let current = ""
  for (const l of data.split("\n")){
    if (current == "" && l.startsWith("created: ")) {
      out.created = +l.slice(l.indexOf(": ") + ": ".length)
      continue
    }
    if (l == "```") continue
    if (l == "# Abstract"){
      current = "abstract"
      continue
    }
    if (current == "abstract" && l.startsWith("* ")){
      out.emotion = l.slice(2)
      continue
    }
    if (l == "# Detail"){
      current = "detail"
      continue
    }
    if (l.startsWith("# keep: ")){
      out.keep = l.slice(l.indexOf(": ") + ": ".length)
      continue
    }
    if (l == "# Compact"){
      current = "compact"
      continue
    }
    (out as any)[current] += l + "\n"
  }
  out.abstract = out.abstract.trim()
  out.detail = out.detail.trim()
  out.compact = out.compact.trim()
  return out
}

export function formatMemoryMarkdown(memory: Memory): string {
  const parts: string[] = [
    `created: ${memory.created}`,
    "# Abstract",
  ]

  if (memory.abstract) parts.push(memory.abstract)
  if (memory.emotion) parts.push(`* ${memory.emotion}`)

  parts.push("# Detail")
  if (memory.detail) parts.push(memory.detail)

  parts.push(`# keep: ${memory.keep}`)
  parts.push("# Compact")
  if (memory.compact) parts.push(memory.compact)

  return parts.join("\n")
}

function formatCompact(data: string) {
  return loadPrompt("modules/memory.i/compact")
    .replace("${data}", data)
}


function estimateTokens(str: string) {
  // 粗略估算，不依赖 tokenizer
  const cjk = (str.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length
  const rest = str.length - cjk
  return cjk * 1 + rest * 0.25   // CJK 1 token/字；ASCII 约 4 字符/token
}

function keepStrategy(total: ContextMessage[], msgs: ContextMessage[]): "reset" | "keep" | "no-op" {
  const totalCount = estimateTokens(JSON.stringify(total))
  const keepCount = estimateTokens(JSON.stringify(msgs.map(a => a.object())))

  console.log("total", totalCount, "keep", keepCount)

  if (totalCount < KEEP_GATE) return "no-op"
  if (keepCount < KEEP_GATE) return "keep"
  return "reset"
}