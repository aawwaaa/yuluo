import { ClientBusIAgentManager } from "protocol"
import { AgentSession } from "./agent"
import { ServerApp } from "../app"
import { DataHandle, DataFileHandle } from "../data"

type SavedAgentSession = {
  type: string,
  data: any
}

export class AgentManager {
  types: Map<string, new (manager: AgentManager, id: string) => AgentSession> = new Map()
  app: ServerApp
  data: DataHandle
  moduleData: DataFileHandle<{
    actives: string[]
  }>
  cache: Map<string, WeakRef<AgentSession>> = new Map()

  actives: Set<string> = new Set()

  default: (id: string) => AgentSession;
  client: ClientBusIAgentManager

  constructor(app: ServerApp) {
    this.app = app
    this.data = app.data.child("agent")
    this.moduleData = this.data.file("_module")

    this.default = this.register("default", AgentSession)
    this.client = app.root.child<ClientBusIAgentManager>("agent")
  }

  load(id: string): AgentSession {
    const cache = this.cache.get(id)?.deref()
    if (cache) return cache
    const data = this.data.file<SavedAgentSession>(id).load({
      type: "nonexist",
      data: null
    })
    if (!this.types.has(data.type)) throw new Error("Trying load a agent session with invalid type: " + data.type)
    const constructor = this.types.get(data.type)!
    const inst = new constructor(this, id)
    inst.load(data.data)
    this.cache.set(id, new WeakRef(inst))
    return inst
  }

  register<T extends AgentSession<any>>(id: string, cons: new (manager: AgentManager, id: string) => T): (id: string) => T {
    this.types.set(id, cons)
    return (id: string) => new cons(this, id)
  }

  save(session: AgentSession) {
    this.data.file<SavedAgentSession>(session.id).save({
      type: session.type(),
      data: session.save()
    })
  }

  loadModule() {
    const data = this.moduleData.load({
      actives: []
    })
    this.actives = new Set(data.actives)
    this.sync(true)
  }
  saveModule() {
    this.moduleData.save({
      actives: Array.from(this.actives)
    })
  }

  sync(nosave = false) {
    this.client.push({
      actives: Array.from(this.actives.values()).map(a => this.client.path.concat([a]))
    })
    if (!nosave)
      this.saveModule()
  }
}
