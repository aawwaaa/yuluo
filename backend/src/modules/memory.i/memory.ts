import { AgentSession } from "../../core/agent";
import { ServerApp } from "../../core/app";
import { DataFileHandle, DataHandle } from "../../core/data";
import { Instance } from "../../core/inst";
import { InstanceModule } from "../../core/module";
import { loadPrompt } from "../../core/prompt";
import { SystemRequestTriggerDispatch, TriggerDispatch } from "../../core/trigger";
import { datetimeidpath } from "../../core/util";
import { ASMContext, CTX } from "../context.as/context";
import { IMEmotion } from "../emotion.i/emotion";
import { IMPrompt } from "../prompt.i/prompt";
import { extractContext } from "./context";
import { MemoryDatabase, type MemoryDatabaseConfig } from "./database";

/** Tunable parameters of the passive recall curve. */
export type IMMemoryConfig = {
  k: number
  alpha: number
}

const DEFAULT_CONFIG: IMMemoryConfig = {
  k: 3.7,
  alpha: 5.8
}

/** Accepted by `config`: `database` is forwarded, the curve fields are stored. */
export type MemoryModuleConfigPatch = Partial<IMMemoryConfig> & {
  database?: Partial<MemoryDatabaseConfig>
}

type MemorizeProcessData = {
  checkpoint: string,
  session: string
}

const defaultPromptConfig = {
  alter: "modules/memory.i/alter",
  template: "modules/memory.i/template",
  value: loadPrompt("modules/memory.i/default")
}

export const PROMPT_MEMORY = "memory"

export type Memory = {
  checkpoint: string,
  created: number,
  abstract: string,
  emotion: string,
  detail: string,
  keep: string
}

export class IMMemory extends InstanceModule {
  data: DataHandle
  moduleData: DataFileHandle<{
    checkpoint: string,
    proceedingMemorize: [string, MemorizeProcessData][],
    actives: string[],
    config: IMMemoryConfig
  }>

  private _offs: (() => void)[] = []

  checkpoint: string = datetimeidpath()
  actives: string[] = []

  proceedingMemorize: Record<string, {data: MemorizeProcessData, promise: Promise<void>}> = {}

  context?: ASMContext

  database: MemoryDatabase

  /** Passive recall curve parameters, restored by `load` and persisted by `config`/`save`. */
  configData: IMMemoryConfig

  constructor(protected inst: Instance, public id: string) {
    super(inst, id)
    this.data = inst.data.child(id)
    this.moduleData = this.data.file("_module")
    this.database = new MemoryDatabase(this.data.child("_database"))
    this.configData = { ...DEFAULT_CONFIG }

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
      config: { ...DEFAULT_CONFIG }
    })
    this.checkpoint = d.checkpoint
    this.actives = d.actives
    this.configData = { ...DEFAULT_CONFIG, ...d.config }
    this.proceedingMemorize = Object.fromEntries(d.proceedingMemorize.map(([k, v]) => ([k, {
      data: v, promise: this.resumeMemorize(v)
    }])))
  }

  save(): void {
    super.save()

    this.moduleData.save({
      checkpoint: this.checkpoint,
      actives: this.actives,
      proceedingMemorize: Object.entries(this.proceedingMemorize).map(a => [a[0], a[1].data]),
      config: this.configData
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
    const ctx = this.inst.agent.primary(ASMContext)
    if (ctx) {
      this.context = ctx
      ctx.currentSegment = this.checkpoint
      ctx.add(() => this.actives.map(checkpoint => this.attachMemory(this.get(checkpoint)!))
        .map(a => ({
          role: "user",
          content: a.replace(`memory`, `memory active`)
        })), CTX.immutable)
      ctx.add(() => [{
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

  defaultPrompt(cfg: Partial<typeof defaultPromptConfig> = defaultPromptConfig) {
    const prompt = this.inst.primary(IMPrompt)
    if (!prompt) throw new Error("Required IMPrompt but found nothing.")
    prompt.default(PROMPT_MEMORY, {
      ...defaultPromptConfig, ...cfg
    })
  }

  memorize() {
    const checkpoint = datetimeidpath()
    const id = this.inst.namespace() + "memory/" + checkpoint
    const agent = IMMemory.cons(id)
    this.inst.agent.copyTo(agent)
    const prompt = this.getPrompt()
    agent.finishToolCallsWithEmpty()
    agent.toolChoices = "none"
    agent.props.thinking = { type: "enabled" }
    agent.dispatch(new SystemRequestTriggerDispatch(
      "memorize",
      loadPrompt(prompt.template!)
        .replace("${checkpoint}", this.checkpoint)
        .replace("${prompt}", prompt.value)
      ))
    const data = {
      checkpoint, session: agent.id
    } as MemorizeProcessData
    const o = this.proceedingMemorize[data.checkpoint] = {
      data, promise: this.resumeMemorize(data)
    }
    this.save()
    return o
  }

  async resumeMemorize(data: MemorizeProcessData): Promise<void> {
    if (this.proceedingMemorize[data.checkpoint])
      return await this.proceedingMemorize[data.checkpoint].promise

    const agent = this.inst.manager.app.agent.load(data.session)
    await agent.resume()
    const msg = agent.context.findLast(m => m.data.role == "assistant")?.data.content

    const memRaw = this.attachMetadata(msg as string)

    // TODO context clip, RAG, ...
    this.data.raw(data.checkpoint + ".md").save(memRaw)

    delete this.proceedingMemorize[data.checkpoint]
    this.setCheckpoint(data.checkpoint)
    this.actives.push(data.checkpoint)
    this.save()

    const mem = parseMemoryMarkdown(data.checkpoint, memRaw)

    await this.database.add(mem)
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

  private getPrompt() {
    const p = this.inst.primary(IMPrompt)?.of(PROMPT_MEMORY, defaultPromptConfig) ?? defaultPromptConfig
    return p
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

  static cons: (id: string) => IMMemorizeAS
  
  static register(app: ServerApp) {
    InstanceModule.registry.set("memory", IMMemory)

    IMMemory.cons = app.agent.register("memorize_as", IMMemorizeAS)
  }
}

class IMMemorizeAS extends AgentSession {
  type(): string {
    return "memorize_as"
  }
}

function parseMemoryMarkdown(checkpoint: string, data: string): Memory {
  const out = {
    checkpoint,
    created: Date.now(),
    abstract: "",
    emotion: "",
    detail: "",
    keep: ""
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
    (out as any)[current] += l + "\n"
  }
  out.abstract = out.abstract.trim()
  out.detail = out.detail.trim()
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