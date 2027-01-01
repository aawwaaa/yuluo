import type { ClientBusIMemory, Memory } from "protocol";
import { ServerApp } from "../../core/app";
import { DataFileHandle, DataHandle } from "../../core/data";
import { Instance } from "../../core/inst";
import { InstanceModule } from "../../core/module";
import { loadPrompt } from "../../core/prompt";
import { datetimeidpath } from "../../core/util";
import { AgentJobData, AgentJobFactory } from "../../util/job";
import { ASMContext, CTX } from "../context.as/context";
import { IMEmotion } from "../emotion.i/emotion";
import { PromptConfig, PromptDef, promptDef } from "../prompt.i/util";
import { CompactJob, imMemoryCreateCompact, imMemoryRegisterCompact } from "./compact";
import { MemoryDatabase, type MemoryDatabaseConfig } from "./database";
import { formatMemoryMarkdown, imMemoryCreateMemorize, imMemoryRegisterMemorize, MemorizeJob, parseMemoryMarkdown } from "./memorize";
import { imMemoryPassiveRecall } from "./passive";
import { imMemoryRegisterTools, IMMemoryTools } from "./tool";
import { contentObject, ContextMessageModuleInput, ContextMessageReminder } from "../../core/agent/message/message";

// ===========================================================================
// Config
// ===========================================================================

/** Tunable parameters of the passive recall curve. */
export type IMMemoryConfig = {
  k: number
  alpha: number,

  recallGate: number,

  maxActives: number
}

const DEFAULT_CONFIG: IMMemoryConfig = {
  k: 15.1,
  alpha: 4.1,

  recallGate: 10,

  maxActives: 3
}

/** Accepted by `config`: `database` is forwarded, the curve fields are stored. */
export type MemoryModuleConfigPatch = Partial<IMMemoryConfig> & {
  database?: Partial<MemoryDatabaseConfig>
}
export const PROMPT_MEMORY = "memory"
export const PROMPT_COMPACT = "compact"

// ===========================================================================
// Data model
// ===========================================================================

export type { Memory } from "protocol";

// ===========================================================================
// Module
// ===========================================================================

export class IMMemory extends InstanceModule {
  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  data: DataHandle
  persistData: DataFileHandle<string>
  moduleData: DataFileHandle<{
    checkpoint: string,
    proceedingMemorize: [string, AgentJobData][],
    actives: string[],
    config: IMMemoryConfig,
    proceedingCompact: AgentJobData | null,

    notes: string[]
  }>

  private _offs: (() => void)[] = []

  checkpoint: string = datetimeidpath()
  actives: string[] = []
  persist: string = ""
  notes: string[] = []

  proceedingMemorize: Record<string, MemorizeJob> = {}
  proceedingCompact: CompactJob | null = null

  database: MemoryDatabase

  /** Passive recall curve parameters, restored by `load` and persisted by `config`/`save`. */
  configData: IMMemoryConfig

  promptMemory: PromptDef<PromptConfig>
  promptCompact: PromptDef<PromptConfig>

  client: ClientBusIMemory

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  constructor(protected inst: Instance, public id: string) {
    super(inst, id)
    this.data = inst.data.child(id)
    this.client = inst.client.child<ClientBusIMemory>(id)

    this.moduleData = this.data.file("_module")
    this.persistData = this.data.raw("persist.md")
    this.database = new MemoryDatabase(this.data.child("_database"))
    this.configData = { ...DEFAULT_CONFIG }

    this.promptMemory = promptDef(this.inst, PROMPT_MEMORY, "modules/memory.i/memory")
    this.promptCompact = promptDef(this.inst, PROMPT_COMPACT, "modules/memory.i/compact")

    this._offs.push(this.inst.agent.event.on("reset", () => {
      const checkpoint = datetimeidpath()
      this.setCheckpoint(checkpoint)
      this.inst.agent.tools.push(...Object.values(IMMemory.tools))
    }))
    this._offs.push(this.inst.agent.event.on("resetPre", () => {
      this.initModsData()
    }))

    this._offs.push(this.inst.agent.event.on("providerMessage", async () => {
      await this.passiveRecall()
    }))

    this.client.handle("debug.memorize", async () => {
      const job = this.createMemorize()
      await job.resume(this)
    })
    this.client.handle("debug.compact", async () => {
      await this.createCompact()
    })
    this.client.handle("list", async (path: string) => {
      const virtual = []
      if ([""].includes(path.trim())) virtual.push("persist");
      if (["persist"].includes(path.trim())) return ["$persist.md"]
      return virtual.concat(this.data.list(path).filter(a => a != "_module.json" && a != "_database" && a != "persist.md"))
    })
    this.client.handle("get", async (cp: string) => {
      if (cp == "persist/$persist") return {
        checkpoint: "persist/$persist",
        created: 0,
        abstract: "",
        emotion: "",
        detail: this.persist,
        keep: "",
        compact: ""
      }
      return this.get(cp)
    })
    // this.client.handle("delete", async (cp: string) => this.delete(cp))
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
      proceedingCompact: null,
      notes: []
    })
    this.checkpoint = d.checkpoint
    this.actives = d.actives
    this.configData = { ...DEFAULT_CONFIG, ...d.config }
    this.proceedingMemorize = Object.fromEntries(d.proceedingMemorize.map(([k, v]) => ([k, IMMemory.jobMemorize.load(v)!])))
    this.proceedingCompact = IMMemory.jobCompact.load(d.proceedingCompact)

    this.persist = this.persistData.load("")
    this.notes = d.notes

    this.sync()
  }

  save(): void {
    super.save()

    this.sync()

    this.moduleData.save({
      checkpoint: this.checkpoint,
      actives: this.actives,
      proceedingMemorize: Object.entries(this.proceedingMemorize).map(a => [a[0], a[1].save()]),
      config: this.configData,
      proceedingCompact: this.proceedingCompact?.save() ?? null,
      notes: this.notes,
    })
    this.persistData.save(this.persist)
  }

  sync() {
    this.client.push({
      actives: this.actives,
      checkpoint: this.checkpoint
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
      this.context.add(() => [new ContextMessageModuleInput("memory.i").with({
          content: contentObject(formatPersistMemory(this.persist))
        })], CTX.immutable - 1, "memory.i persist")
      this.context.add(() => 
        this.actives
          .filter(checkpoint => {
            if (this.get(checkpoint)) return true
            this.inst.log("[memory.i] [" + this.id + "] Missing: ", checkpoint)
            return false
          })
          .map(checkpoint => this.attachMemory(this.get(checkpoint)!, "active"))
          .map(a => new ContextMessageModuleInput("memory.i").with({
            content: contentObject(a)
          })), CTX.immutable, "memory.i active")
      this.context.add(() => [new ContextMessageModuleInput("memory.i").with({
          content: contentObject(formatNotes(this.notes))
        })], CTX.mutable, "memory.i notes")
      this.context.add(() => [new ContextMessageReminder("memory.i", "checkpoint").with({
        content: contentObject("<memory.i>Checkpoint: " + this.checkpoint + "</memory.i>")
      })], CTX.context, "memory.i")
    }
    return this
  }

  setCheckpoint(checkpoint: string) {
    this.checkpoint = checkpoint
    this.save()

    if (this.context) this.context.label(checkpoint)
  }

  clientPath(): string[] | null {
    return this.client.path
  }

  // -------------------------------------------------------------------------
  // Memory CRUD
  // -------------------------------------------------------------------------

  async add(checkpoint: string, raw: string, withEmotion = false): Promise<Memory> {
    const memRaw = this.attachMetadata(raw)

    this.data.raw(checkpoint + ".md").save(memRaw)

    this.actives.push(checkpoint)
    this.save()

    const mem = parseMemoryMarkdown(checkpoint, memRaw)

    const emotion = this.inst.primary(IMEmotion)

    if (withEmotion && emotion) emotion.update(mem.emotion)

    await this.database.add(mem)

    return mem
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

  async modify(checkpoint: string, n: Memory): Promise<Memory> {
    n = {...n, checkpoint}
    const d = formatMemoryMarkdown(n)
    this.database.remove(checkpoint)

    this.data.raw(checkpoint + ".md").save(d)
    await this.database.add(n)

    return n
  }

  // -------------------------------------------------------------------------
  // Attachment
  // -------------------------------------------------------------------------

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
  
  protected attachMetadata(msg: string) {
    return `created: ${Date.now()}
${msg}`
  }

  // -------------------------------------------------------------------------
  // Passive recall
  // -------------------------------------------------------------------------

  passiveRecall = imMemoryPassiveRecall

  passiveRecallCurve(weight: number) {
    const c = this.configData
    return 1/(1+Math.pow(c.k / weight, c.alpha))
  }

  static sampleRecallRandom(T: number, k = 1): number {
    const t = Math.max(-1, Math.min(1, T))
    const theta = Math.exp(-k * Math.abs(t)) // T=0 -> theta=1 -> 退化为均匀
    const u = Math.random()
    return t >= 0 ? u ** theta : 1 - (1 - u) ** theta
  }

  // -------------------------------------------------------------------------
  // Jobs, tools & registration
  // -------------------------------------------------------------------------

  static jobMemorize: AgentJobFactory<MemorizeJob>

  createMemorize = imMemoryCreateMemorize

  static jobCompact: AgentJobFactory<CompactJob>

  createCompact = imMemoryCreateCompact

  static tools: IMMemoryTools
  
  static register(app: ServerApp) {
    InstanceModule.registry.set("memory", IMMemory)
    this.jobMemorize = imMemoryRegisterMemorize(app)
    this.jobCompact = imMemoryRegisterCompact(app)

    this.tools = imMemoryRegisterTools(app)
  }
}

// ===========================================================================
// Prompt formatting
// ===========================================================================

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

function formatPersistMemory(persist: string) {
  return `<memory persist>\n${persist}\n</memory>`
}

function formatNotes(notes: string[]) {
  return `<memory notes>\n${notes.join("\n")}\n</memory>`
}
