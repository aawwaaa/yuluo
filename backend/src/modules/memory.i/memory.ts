import { AgentSession, Message } from "../../core/agent";
import { ServerApp } from "../../core/app";
import { DataFileHandle, DataHandle } from "../../core/data";
import { Instance } from "../../core/inst";
import { InstanceModule } from "../../core/module";
import { loadPrompt } from "../../core/prompt";
import { ProviderMessage } from "../../core/provider";
import { SystemRequestTriggerDispatch, TriggerDispatch } from "../../core/trigger";
import { datetimeidpath } from "../../core/util";
import { AgentJobData, AgentJobFactory, InstanceForkOutputCaptureJob } from "../../util/job";
import { ASMContext, CTX } from "../context.as/context";
import { IMEmotion } from "../emotion.i/emotion";
import { IMPrompt } from "../prompt.i/prompt";
import { PromptConfig, PromptDef, promptDef } from "../prompt.i/util";
import { extractContext } from "./context";
import { MemoryDatabase, type MemoryDatabaseConfig } from "./database";

const KEEP_GATE = 10_000 // tokens(estimated)

/** Tunable parameters of the passive recall curve. */
export type IMMemoryConfig = {
  k: number
  alpha: number,

  maxActives: number
}

const DEFAULT_CONFIG: IMMemoryConfig = {
  k: 17.1,
  alpha: 4.1,

  maxActives: 3
}

/** Accepted by `config`: `database` is forwarded, the curve fields are stored. */
export type MemoryModuleConfigPatch = Partial<IMMemoryConfig> & {
  database?: Partial<MemoryDatabaseConfig>
}

type MemorizeJob = InstanceForkOutputCaptureJob<IMMemorizeAS, {
  checkpoint: string
}, [IMMemory], void>

type CompactJob = InstanceForkOutputCaptureJob<IMCompactAS, {}, [IMMemory], void>

export const PROMPT_MEMORY = "memory"
export const PROMPT_COMPACT = "compact"

export type Memory = {
  checkpoint: string,
  created: number,
  abstract: string,
  emotion: string,
  detail: string,
  keep: string,
  compact: string
}

export class IMMemory extends InstanceModule {
  data: DataHandle
  moduleData: DataFileHandle<{
    checkpoint: string,
    proceedingMemorize: [string, AgentJobData][],
    actives: string[],
    config: IMMemoryConfig,
    proceedingCompact: AgentJobData | null
  }>

  private _offs: (() => void)[] = []

  checkpoint: string = datetimeidpath()
  actives: string[] = []

  proceedingMemorize: Record<string, MemorizeJob> = {}
  proceedingCompact: CompactJob | null = null

  database: MemoryDatabase

  /** Passive recall curve parameters, restored by `load` and persisted by `config`/`save`. */
  configData: IMMemoryConfig

  promptMemory: PromptDef<PromptConfig>
  promptCompact: PromptDef<PromptConfig>

  constructor(protected inst: Instance, public id: string) {
    super(inst, id)
    this.data = inst.data.child(id)

    this.moduleData = this.data.file("_module")
    this.database = new MemoryDatabase(this.data.child("_database"))
    this.configData = { ...DEFAULT_CONFIG }

    this.promptMemory = promptDef(this.inst, PROMPT_MEMORY, "modules/memory.i/memory")
    this.promptCompact = promptDef(this.inst, PROMPT_COMPACT, "modules/memory.i/compact")

    this._offs.push(this.inst.agent.event.on("reset", () => {
      const checkpoint = datetimeidpath()
      this.setCheckpoint(checkpoint)
    }))
    this._offs.push(this.inst.agent.event.on("resetPre", () => {
      this.initModsData()
    }))

    this._offs.push(this.inst.agent.event.on("providerMessage", async () => {
      await this.passiveRecall()
    }))
  }

  get context(): ASMContext | undefined { return this.inst.agent.primary(ASMContext) }

  initModsData() {
    this.inst.agent.mods.memory = {
      known: []
    }
  }

  detach(): void {
    this._offs.forEach(f => f())
    super.detach()
  }

  load(): void {
    super.load()

    const d = this.moduleData.load({
      checkpoint: datetimeidpath(),
      proceedingMemorize: [],
      actives: [],
      config: { ...DEFAULT_CONFIG },
      proceedingCompact: null
    })
    this.checkpoint = d.checkpoint
    this.actives = d.actives
    this.configData = { ...DEFAULT_CONFIG, ...d.config }
    this.proceedingMemorize = Object.fromEntries(d.proceedingMemorize.map(([k, v]) => ([k, IMMemory.memorizeJob.load(v)!])))
    this.proceedingCompact = IMMemory.compactJob.load(d.proceedingCompact)
  }

  save(): void {
    super.save()

    this.moduleData.save({
      checkpoint: this.checkpoint,
      actives: this.actives,
      proceedingMemorize: Object.entries(this.proceedingMemorize).map(a => [a[0], a[1].save()]),
      config: this.configData,
      proceedingCompact: this.proceedingCompact?.save() ?? null
    })
  }

  /**
   * Merges `partial` into `configData` and persists it. A `database` field is
   * passed through to the underlying `MemoryDatabase` instead of being stored.
   */
  config(partial: MemoryModuleConfigPatch): void {
    const { database, ...curve } = partial
    Object.assign(this.configData, curve)
    if (database) this.database.config(database)
    this.save()
  }

  type(): string {
    return "memory"
  }

  inject(): this {
    super.inject()
    if (this.context) {
      this.context.currentSegment = this.checkpoint
      this.context.add(() => this.actives.map(checkpoint => this.attachMemory(this.get(checkpoint)!, "active"))
        .map(a => ({
          role: "user",
          content: a
        })), CTX.immutable)
      this.context.add(() => [{
        role: "system",
        content: "<memory.i>Checkpoint: " + this.checkpoint + "</memory.i>"
      }], CTX.context)
    }
    return this
  }

  setCheckpoint(checkpoint: string) {
    this.checkpoint = checkpoint
    this.save()

    if (this.context) this.context.label(checkpoint)
  }

  get(checkpoint: string): Memory | null {
    if (!this.data.existsRaw(checkpoint + ".md")) return null
    return parseMemoryMarkdown(checkpoint, this.data.raw(checkpoint + ".md").load(""))
  }

  delete(checkpoint: string): void {
    if (!this.data.existsRaw(checkpoint + ".md")) return
    this.database.remove(checkpoint)
    const i = this.actives.indexOf(checkpoint)
    if (i != -1){
      this.actives.splice(i, 1)
      this.save()
    }
    this.data.raw(checkpoint + ".md").delete()
  }

  attachMemory(memory: Memory, extra = "") {
    if (extra.length != 0) extra = " " + extra
    if (!this.inst.agent.mods.memory) this.initModsData()
    const d = this.inst.agent.mods.memory
    if (d.known.includes(memory.checkpoint)) {
      return formatMemoryKnown(memory, extra)
    } else {
      d.known.push(memory.checkpoint)
      return formatMemory(memory, extra)
    }
  }

  isAttached(checkpoint: string) {
    return this.inst.agent.mods.memory?.known.includes(checkpoint)
  }


  async recall(query: string) {
    const emotion = this.inst.primary(IMEmotion).current ?? ""
    const result = await this.database.query(query, emotion, Date.now())

    // TODO: tool: recall, detail
  }

  async passiveRecall() {
    const query = extractContext(this.inst)

    const emotion = this.inst.primary(IMEmotion).current ?? ""
    const result = await this.database.query(query, emotion, Date.now())

    const p = result.map(([cp, weight]) => [cp, this.passiveRecallCurve(weight)] as [string, number])
      .filter(([cp, _]) => !this.isAttached(cp))

    const tempeature = 0 // TODO: recall tempeature

    for (const [cp, probability] of p) {
      const rand = IMMemory.sampleRecallRandom(tempeature)

      const mem = this.get(cp)
      if (mem) {
        if (rand < probability) {
          const dispatch = new PassiveMemoryTriggerDispatch(mem, this)
          await this.inst.agent.dispatch(dispatch)
          this.database.enforce(cp, Date.now())
        }
      }
    }
  }
  
  protected attachMetadata(msg: string) {
    return `created: ${Date.now()}
${msg}`
  }

  private passiveRecallCurve(weight: number) {
    const c = this.configData
    return 1/(1+Math.pow(c.k / weight, c.alpha))
  }

  private static sampleRecallRandom(T: number, k = 1): number {
    const t = Math.max(-1, Math.min(1, T))
    const theta = Math.exp(-k * Math.abs(t)) // T=0 -> theta=1 -> 退化为均匀
    const u = Math.random()
    return t >= 0 ? u ** theta : 1 - (1 - u) ** theta
  }

  static memorizeJob: AgentJobFactory<MemorizeJob>
  
  createMemorize() {
    const checkpoint = datetimeidpath()
    this.setCheckpoint(checkpoint)
    const prompt = this.promptMemory.get()
    const job = IMMemory.memorizeJob.create(this.inst.agent,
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
    return job
  }

  async postMemorize(msg: string, job: MemorizeJob) {
    const memRaw = this.attachMetadata(msg as string)

    const checkpoint = job.data.checkpoint

    this.data.raw(checkpoint + ".md").save(memRaw)

    delete this.proceedingMemorize[checkpoint]
    this.actives.push(checkpoint)
    this.save()

    const mem = parseMemoryMarkdown(checkpoint, memRaw)
    // TODO context clip, ...
    // FIXME: current impl: clear context

    const emotion = this.inst.primary(IMEmotion)

    if (emotion) emotion.update(mem.emotion)

    await this.database.add(mem)

    const total = this.context?.pull() ?? [];

    const cut = mem.keep == "new"? this.checkpoint: mem.keep

    const msgs = this.context?.filter(s => this.context!.after(cut, s)) ?? []
    await this.inst.agent.reset()

    const strategy = keepStrategy(total, msgs)
    console.log("Strategy: ", strategy)

    switch (strategy) {
      case "reset":
        await this.inst.agent.reset()

        this.inst.agent.appendMessage({
          role: "assistant",
          content: formatCompact(mem.compact)
        })

        break
      case "keep":
        await this.inst.agent.reset()

        this.inst.agent.appendMessage({
          role: "assistant",
          content: formatCompact(mem.compact)
        })

        for (const msg of msgs) this.inst.agent.appendMessage(msg.data, msg.meta)
        break
      case "no-op":

        this.inst.agent.appendMessage({
          role: "assistant",
          content: formatCompact(mem.compact)
        })

        break
    }
  }

  static compactJob: AgentJobFactory<CompactJob>

  async compact() {
    if (this.proceedingCompact) return this.proceedingCompact.resume(this)
    const prompt = this.promptCompact.get()
    this.proceedingCompact = IMMemory.compactJob.create(this.inst.agent, 
      loadPrompt(prompt.template)
        .replace("${maxActives}", this.configData.maxActives.toString())
        .replace("${prompt}", prompt.value),
      "compact", {})
    this.save()
    return this.proceedingCompact.resume(this)
  }

  async postCompact(msg: string) {
    const result = parseCompactMarkdown(msg)
    
    const emotion = this.inst.primary(IMEmotion)
    if (emotion) emotion.update(result.emotion)

    if (result.actives.length > this.configData.maxActives)
      result.actives.length = this.configData.maxActives
    
    this.actives = result.actives

    if (this.context?.isClean())
      await this.inst.agent.reset()
    
    this.proceedingCompact = null
    this.save()
  }
  
  static register(app: ServerApp) {
    InstanceModule.registry.set("memory", IMMemory)

    const memorizeCons = app.agent.register("memorize_as", IMMemorizeAS)
    const compactCons = app.agent.register("compact_as", IMCompactAS)

    this.memorizeJob = new AgentJobFactory(InstanceForkOutputCaptureJob, {
      manager: app.agent,
      cons: memorizeCons,
      namespace: "memory",
      source: "memorize",
      post: async (msg, job, m) => {
        await m.postMemorize(msg, job)
      }
    })
    this.compactJob = new AgentJobFactory(InstanceForkOutputCaptureJob, {
      manager: app.agent,
      cons: compactCons,
      namespace: "memory",
      source: "compact",
      post: async (msg, _, m) => {
        await m.postCompact(msg)
      },
    })
  }
}

class IMMemorizeAS extends AgentSession {
  type(): string {
    return "memorize_as"
  }
}
class IMCompactAS extends AgentSession {
  type(): string {
    return "compact_as"
  }
}

function parseMemoryMarkdown(checkpoint: string, data: string): Memory {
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
function parseCompactMarkdown(data: string) {
  const out = {
    emotion: "",
    actives: [] as string[]
  }
  let current = ""
  for (const l of data.split("\n")){
    if (l == "```") continue
    if (l == "# Reflection"){
      current = "reflection"
      continue
    }
    if (current == "reflection" && l.startsWith("* ")){
      out.emotion = l.slice(2)
      continue
    }
    if (l == "# Actives"){
      current = "actives"
      continue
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

class PassiveMemoryTriggerDispatch implements TriggerDispatch {
  data: string

  constructor(memory: Memory, module: IMMemory) {
    this.data = module.attachMemory(memory, "passive")
  }

  content(): string {
    return this.data
  }
  role(): string {
    return "user"
  }
  nextRequired(): boolean {
    return false
  }
}

class MemoryTriggerDispatch implements TriggerDispatch {
  data: string

  constructor(memory: Memory, module: IMMemory) {
    this.data = module.attachMemory(memory)
  }

  content(): string {
    return this.data
  }
  role(): string {
    return "user"
  }
  nextRequired(): boolean {
    return false
  }
}

function formatMemory(memory: Memory, extra = "") {
  return loadPrompt("modules/memory.i/memory")
    .replace("${extra}", extra)
    .replace("${checkpoint}", memory.checkpoint)
    .replace("${emotion}", memory.emotion)
    .replace("${abstract}", memory.abstract)
}

function formatMemoryKnown(memory: Memory, extra = "") {
  return `<memory${extra} known cp="${memory.checkpoint}" />`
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

function keepStrategy(total: ProviderMessage[], msgs: Message<any>[]): "reset" | "keep" | "no-op" {
  const totalCount = estimateTokens(JSON.stringify(total))
  const keepCount = estimateTokens(JSON.stringify(msgs.map(a => a.data)))

  console.log("total", totalCount, "keep", keepCount)

  if (totalCount < KEEP_GATE) return "no-op"
  if (keepCount < KEEP_GATE) return "keep"
  return "reset"
}