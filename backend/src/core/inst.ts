import { AgentSession, AgentSessionBasePersist } from "./agent";
import { ServerApp } from "./app";
import { ClientBus } from "./client";
import { DataFileHandle, DataHandle } from "./data";
import { simpleTool } from "./tool";
import { UserMessageTriggerDispatch } from "./trigger";

type InstPersist = {
  
}

export class Instance {
  agent!: InstanceAgentSession
  client: ClientBus

  id: string
  data: DataFileHandle<InstPersist>

  state: "idle" | "run" = "idle"

  constructor(protected manager: InstanceManager, id: string) {
    this.id = id
    this.client = manager.client.child(id)
    this.data = manager.data.file(id)

    this.client.handle("message", (msg) => {
      this.agent.dispatch(new UserMessageTriggerDispatch(msg))
      this.client.emit("message", {
        role: "user", content: msg
      })
    })
  }

  init() {
    this.agent = this.manager.type(this.id)
    this.agentReady()
    this.sync()
    // this.agent inits externally
  }
  remove() {
    this.agent.remove()
  }

  load() {
    const _data = this.data.load({})
    this.agent = this.manager.app.agent.load(this.id) as InstanceAgentSession
    this.agentReady()
    this.sync()
  }
  save() {
    this.manager.app.agent.save(this.agent)
    this.data.save({})
  }

  agentReady() {
    this.agent.instance = this
    this.agent.tools = [
      this.manager.sayTool
    ]
    this.agent.event.updater("state", () => {
      this.state = this.agent.state != "idle"? "run": "idle"
      this.sync()
    })
  }
  agentSay(words: string) {
    this.client.emit("message", {
      role: "instance", content: words
    })
  }

  sync() {
    this.client.push({
      agent: this.agent.client.path,
      state: this.state
    })
  }
}

export class InstanceAgentSession extends AgentSession<AgentSessionBasePersist, {
  mods: Record<string, any>
}> {
  instance!: Instance

  type(): string {
    return "inst"
  }

  _generateMetadataFor(message: any): { mods: Record<string, any>; } {
    return Object.assign({
      mods: {}
    }, super._generateMetadataFor(message))
  }
}

export class InstanceManager {
  app: ServerApp
  data: DataHandle
  moduleData: DataFileHandle<{
    instances: string[]
  }>
  
  client: ClientBus

  type: (id: string) => InstanceAgentSession
  insts: Map<string, Instance> = new Map()

  sayTool!: string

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
    setTimeout(() => this.sync())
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
      instances: Array.from(this.insts.keys())
    })
  }

  registerTool() {
    this.sayTool = this.app.tool.register(simpleTool<{
      words: string
    }>({
      name: "inst_say",
      description: "Always returns empty.",
      parameters: {
        type: "object",
        properties: {
          "words": {
            type: "string",
            maxLength: 48
          }
        }
      }
    }, async (agent, {words}) => {
      if (agent instanceof InstanceAgentSession) {
        agent.instance.agentSay(words)
        return ""
      }
      throw new Error("Must be InstanceAgentSession to call this tool.")
    }))
  }
}