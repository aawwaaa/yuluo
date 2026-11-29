import { AgentSession, AgentSessionBasePersist } from "./agent";
import { ServerApp } from "./app";
import { ClientBus } from "./client";
import { DataFileHandle, DataHandle } from "./data";
import { EventBus } from "./event";
import { InstanceModule } from "./module";
import { FinishReason, ProviderMessage, ProviderProps } from "./provider";
import { simpleTool } from "./tool";
import { transcriptInstance } from "./transcript";
import { UserMessageTriggerDispatch } from "./trigger";

type InstPersist = {
  modules: [string, string][],
  agentInited: boolean
}

export type InstanceStatusData = {type: string, message: string, meta: any} | null

export class Instance {
  agent!: InstanceAgentSession
  agentInited: boolean = false
  client: ClientBus<{
    agent: string[],
    state: string,
    modules: Record<string, [type: string, path: string[]]>,
    statusData: InstanceStatusData
  }>

  id: string
  data: DataHandle
  instData: DataFileHandle<InstPersist>

  state: "idle" | "run" = "idle"
  event = new EventBus<{
    message: [{ role: string, content: string }]
  }>()

  modules: Map<string, InstanceModule> = new Map()
  unsolvedModules: [string, string][] = []

  statusData: InstanceStatusData = null

  constructor(public manager: InstanceManager, id: string) {
    this.id = id
    this.client = manager.client.child(id)
    this.data = manager.data.child(id)
    this.instData = this.data.file("_inst")

    this.client.handle("message", async (msg) => {
      if (!this.agentInited) await this.agent.reset()
      this.agent.toolsRequired = true
      this.agent.dispatch(new UserMessageTriggerDispatch(msg))
      this.event.emit("message", {
        role: "user", content: msg
      })
    })

    this.event.on("message", (m) => {
      transcriptInstance(this, m)
      this.client.emit("message", m)
    })
  }

  init() {
    this.agent = this.manager.type(this.namespace() + "agent")
    this.agentReady()
    this.sync()
    // this.agent inits externally
  }
  remove() {
    for (const m of this.modules.values()) {
      m.remove()
    }
    this.agent.remove()
  }

  namespace() {
    return "inst/" + this.id + "/"
  }

  load() {
    const data = this.instData.load({
      modules: [],
      agentInited: false
    })
    this.agentInited = data.agentInited
    this.agent = this.manager.app.agent.load(this.namespace() + "agent") as InstanceAgentSession
    this.agentReady()
    for (const [type, id] of data.modules) {
      const t = InstanceModule.registry.get(type)
      if (!t) {
        this.unsolvedModules.push([type, id])
        continue
      }
      const m = new t(this, id)
      this.modules.set(id, m)
      m.load()
    }
    for (const m of this.modules.values()) {
      m.inject()
    }
    this.sync()
    return data
  }
  save() {
    this.manager.app.agent.save(this.agent)
    for (const m of this.modules.values()) m.save()
    this.instData.save({
      modules: [...this.modules.entries()].map(([k, v]) => [k, v.type()] as [string, string]).concat(this.unsolvedModules),
      agentInited: this.agentInited
    })
  }

  agentReady() {
    this.agent.instance = this
    this.agent.event.on("reset", () => {
      this.agent.tools.push(this.manager.toolSay, this.manager.toolInner)
      this.agentInited = true
      this.save()
    })
    this.agent.event.updater("state", () => {
      this.state = this.agent.state != "idle"? "run": "idle"
      this.sync()
    })
  }
  agentSay(words: string) {
    this.event.emit("message", {
      role: "instance", content: words
    })
  }

  sync() {
    this.client.push({
      agent: this.agent.client.path,
      state: this.state,
      modules: Object.fromEntries([...this.modules.entries()]
        .map(a => [a[0], [a[1].type(), a[1].clientPath()]]).filter(a => a[1][1])),
      statusData: this.statusData
    })
  }

  primary<T>(clazz: new (...args: any[]) => T): T {
    return [...this.modules.values()].find(a => a instanceof clazz) as T
  }

  moduleDef(rec: Record<string, (i: Instance) => InstanceModule>) {
    const ks = [...this.modules.keys(), ...this.unsolvedModules.map(a => a[0])]
    for (const k of ks) {
      if (!Object.hasOwn(rec, k)) this.modules.get(k)?.remove()
    }
    const m = []
    for (const k of Object.keys(rec)) {
      if (!this.modules.has(k)) m.push(rec[k](this))
    }

    m.forEach(m => m.inject())
  }

  info(msg: string, meta: any = {}) {
    this.event.emit("message", {
      role: "info", content: msg, ...meta
    })
  }

  status(type: string, message: string, meta: any = {}) {
    this.statusData = {type, message, meta}
    this.sync()
  }
  statusClear() {
    this.statusData = null
    this.sync()
  }

  log(...args: any) {
    console.log("[" + this.id + "]", ...args)
  }
}

export type InstanceAgentSessionBasePersist = AgentSessionBasePersist & {
  mods: Record<string, any>
}

export class InstanceAgentSessionBase<P extends InstanceAgentSessionBasePersist, M extends {
  mods: Record<string, any>
}> extends AgentSession<P, M> {
  instance!: Instance

  mods: Record<string, any> = {}

  copyTo(target: AgentSession<any, any, any>): void {
    super.copyTo(target)
    if (target instanceof InstanceAgentSessionBase) {
      target.instance = this.instance
      target.mods = JSON.parse(JSON.stringify(this.mods))
    }
  }

  type(): string {
    return "inst-base"
  }

  _generateMetadataFor(message: any): M {
    return Object.assign({
      mods: {}
    }, super._generateMetadataFor(message))
  }

  load(data: P): void {
    super.load(data)
    this.mods = data.mods ?? {}
  }

  save(): P {
    return Object.assign(super.save(), {
      mods: this.mods
    })
  }
}

export class InstanceAgentSessionFork extends InstanceAgentSessionBase<InstanceAgentSessionBasePersist, {
  mods: Record<string, any>
}> {}

export type InstanceAgentSessionPersist = InstanceAgentSessionBasePersist & {
  stop: string | null,
}

export class InstanceAgentSession extends InstanceAgentSessionBase<InstanceAgentSessionPersist, {
  mods: Record<string, any>
}> {
  stop: string | null = null

  toolsRequired: boolean = false

  type(): string {
    return "inst"
  }

  providerGetProps(): ProviderProps {
    const s = super.providerGetProps()
    return Object.assign(s, {
      stop: this.stop? (s.stop ?? []).concat([this.stop]): s.stop,
      tool_choice: this.toolsRequired? "required": s.tool_choice
    })
  }

  async providerMessage(message: ProviderMessage, finish_reason: FinishReason) {
    if (this.stop && finish_reason == "stop") message.content = this.stop
    await super.providerMessage(message, finish_reason)
    this.toolsRequired = false
  }

  load(data: InstanceAgentSessionPersist): void {
    super.load(data)
    this.stop = data.stop
  }

  save(): InstanceAgentSessionPersist {
    return Object.assign(super.save(), {
      stop: this.stop
    })
  }
}

export class InstanceManager {
  app: ServerApp
  data: DataHandle
  moduleData: DataFileHandle<{
    instances: string[]
  }>
  
  client: ClientBus<{
    instances: [name: string, path: string[]]
  }>

  type: (id: string) => InstanceAgentSession
  insts: Map<string, Instance> = new Map()

  toolSay!: string
  toolInner!: string

  event = new EventBus<{
    instCreate: [Instance],
    inst: [Instance]
  }>()

  constructor(app: ServerApp) {
    this.app = app
    this.data = app.data.child("inst")
    this.moduleData = this.data.file("_module")

    this.client = app.root.child("inst")

    this.type = app.agent.register("inst", InstanceAgentSession)
    this.registerTool()
  }

  create(id: string) {
    const inst = new Instance(this, id)
    this.insts.set(id, inst)
    inst.init()
    this.event.emit("instCreate", inst)
    this.event.emit("inst", inst)
    return inst
  }

  loadOrCreate(id: string, init: (inst: Instance) => void) {
    if (this.insts.has(id)) return this.insts.get(id)
    const inst = this.create(id)
    init(inst)
    return inst
  }

  loadModule() {
    const data = this.moduleData.load({
      instances: []
    })
    this.insts.clear()
    for (const id of data.instances) {
      const inst = new Instance(this, id)
      this.insts.set(id, inst)
      inst.load()
      this.event.emit("inst", inst)
    }
    this.sync(true)
  }

  saveModule() {
    for (const v of this.insts.values()) v.save()
    this.moduleData.save({
      instances: Array.from(this.insts.keys())
    })
  }

  sync(nosave = false) {
    if (!nosave)
      this.saveModule()
    this.client.push({
      instances: Array.from(this.insts.entries()).map(([k, v]) => [k, v.client.path])
    })
  }

  registerTool() {
    this.toolSay = this.app.tool.register(simpleTool<{
      words: string
    }>({
      name: "say",
      description: "Always returns empty.",
      parameters: {
        type: "object",
        properties: {
          "words": {
            type: "string"
          }
        }
      }
    }, async (agent, {words}) => {
      ensureInstanceAgentSessionBase(agent)
      agent.instance.agentSay(words)
      return ""
    }))

    this.toolInner = this.app.tool.register(simpleTool<{
      words: string
    }>({
      name: "inner",
      description: "Do nothing, always returns empty.",
      parameters: {
        type: "object",
        properties: {
          "d": {
            type: "string"
          }
        },
        required: ["d"]
      }
    }, async (_1, _2) => {
      return ""
    }))
  }
}
export function ensureInstanceAgentSessionBase(d: any): asserts d is InstanceAgentSessionBase<any, any> {
  if (!(d instanceof InstanceAgentSessionBase)) 
    throw new Error("Must be InstanceAgentSessionBase to call this tool.")
}

export function ensureInstanceAgentSession(d: any): asserts d is InstanceAgentSession {
  if (!(d instanceof InstanceAgentSession)) 
    throw new Error("Must be InstanceAgentSession to call this tool, also unavailable for forks.")
}