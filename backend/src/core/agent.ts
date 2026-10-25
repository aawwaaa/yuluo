import { ServerApp } from "./app";
import { ClientBus } from "./client";
import { DataFileHandle, DataHandle } from "./data";
import { EventBus } from "./event";
import { AgentSessionModule } from "./module";
import { AssistantMessage, FinishReason, ProviderMessage, ProviderProps, ServiceProvider, StreamToken } from "./provider";
import { transcript } from "./transcript";
import { TriggerDispatch } from "./trigger";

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
  client: ClientBus

  constructor(app: ServerApp) {
    this.app = app
    this.data = app.data.child("agent")
    this.moduleData = this.data.file("_module")

    this.default = this.register("default", AgentSession)
    this.client = app.root.child("agent")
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
  }
  saveModule() {
    this.moduleData.save({
      actives: Array.from(this.actives)
    })
  }

  sync() {
    this.saveModule()
  }
}

export type Message<M = any> = {
  data: ProviderMessage,
  meta: M
}

export type AgentSessionBasePersist = {
  context: any
  provider: string,
  state: AgentState,
  props: ProviderProps,
  tools: string[],
  unfinishedDispatches: [content: string, role: string, next: boolean][],

  modules: [string, string, any][]
}

export type AgentSessionBaseEvent = {
  state: [state: string],
  token: [token: StreamToken],
  dispatch: [source: TriggerDispatch, res: { content: string, role: string, prevent: boolean }],
  appendMessage: [message: Message<any>],
  providerMessage: [message: Message<any>]

  remove: [],

  resetPre: [],
  reset: []
}

export type AgentState = "idle" | "run" | "tool_call"

export class AgentSession<D extends AgentSessionBasePersist = AgentSessionBasePersist, Meta extends {} = {}, Event extends AgentSessionBaseEvent = AgentSessionBaseEvent> {
  id: string
  constructor(protected manager: AgentManager, id: string) {
    this.id = id
    this.client = manager.client.child(id)
    manager.cache.set(id, new WeakRef(this))

    this.client.handle("debug.next", async () => {
      await this.next()
    })
    this.client.handle("debug.resume", async () => {
      await this.resume()
    })
    this.client.handle("debug.reset", async () => {
      await this.reset()
    })
    this.client.handle("debug.appendMessage", async (msg) => {
      this.appendMessage(msg)
    })

    this.event.on("reset", () => {
      this.handleReset()
    })
  }
  client: ClientBus
  event = new EventBus<Event>()

  context: Message<Meta>[] = []
  tokenCache: StreamToken[] = []
  provider!: ServiceProvider
  props!: ProviderProps
  tools: string[] = []
  toolChoices: ProviderProps["tool_choice"] = "auto"
  state: AgentState = "idle"

  unfinishedDispatches: [content: string, role: string, next: boolean][] = []

  modules: Map<string, AgentSessionModule<any>> = new Map()
  unsolvedModules: [string, string, any][] = []

  abort: AbortController | null = null
  _promise: Promise<void> = Promise.resolve()
  _resolve: (() => void) | null = null

  type() { return "default" }

  save(): D {
    return {
      context: this.context,
      provider: this.provider.id,
      state: this.state,
      props: this.props,
      tools: this.tools,
      unfinishedDispatches: this.unfinishedDispatches,

      modules: [...this.modules.entries()].map(([id, m]) => [m.type(), id, m.save()]).concat(this.unsolvedModules)
    } as D
  }
  load(data: D) {
    this.context = data.context
    this.provider = this.manager.app.provider.of(data.provider)
    this.state = data.state
    this.props = data.props
    this.tools = data.tools
    this.unfinishedDispatches = data.unfinishedDispatches
    for (const [type, id, d] of data.modules) {
      const t = AgentSessionModule.registry.get(type)
      if (!t) {
        this.unsolvedModules.push([type, id, d])
        continue
      }
      const m = new t(this, id)
      this.modules.set(id, m)
      m.load(d)
    }
    for (const m of this.modules.values()) {
      m.inject()
    }
    this.sync()
  }

  init(provider: ServiceProvider) {
    this.provider = provider
    this.props = JSON.parse(JSON.stringify(provider.defaultProps()))
    this.sync()
  }
  remove() {
    for (const m of this.modules.values()) {
      m.remove()
    }
    this.abort?.abort()
    this.event.emit("remove")
    this.client.remove()
  }

  async reset() {
    await this.event.emit("resetPre")
    await this.event.emit("reset")
    this.triggerSave()
  }
  handleReset() {
    this.tools = []
    this.context = []
    this.unfinishedDispatches = []
    this.backToIdle()
  }

  triggerSave() {
    this.manager.save(this)
  }
  updateState(state: AgentState) {
    this.state = state
    this.event.emit("state", state)

    if (state != "idle" && !this.manager.actives.has(this.id)) {
      this.manager.actives.add(this.id)
      this.manager.sync()
    } else if (state == "idle" && this.manager.actives.has(this.id)) {
      this.manager.actives.delete(this.id)
      this.manager.sync()
    }
    
    this.sync(true)
  }

  sync(push: boolean = false) {
    this.client.data({
      state: this.state,
      context: this.context,
      tokenCache: this.tokenCache,
      modules: Object.fromEntries([...this.modules.entries()]
        .map(a => [a[0], a[1].clientPath()]).filter(a => a[1]))
    })
    if (push) this.client.sync()
  }

  async dispatch(trigger: TriggerDispatch) {
    this._begin()
    const d = {content: trigger.content(), role: trigger.role(), prevent: false}
    await this.event.emit("dispatch" as any, d)
    if (d.prevent) return
    const nextRequired = trigger.nextRequired()
    this.unfinishedDispatches.push([d.content, d.role, nextRequired])
    this.triggerSave()
    if (this.state == "idle") {
      if (nextRequired) this.next()
        else this._fin()
    }
  }

  resume() {
    if (this.abort) return this._promise
    this._begin()
    if (!this.checkAllToolCallsFinished()) {
      this.handleToolCall()
      return this._promise
    }
    for (const [content, _] of this.unfinishedDispatches) {
      this.appendMessage({
        role: "user",
        content
      })
    }
    this.unfinishedDispatches.length = 0
    this.triggerSave()
    if (this.state == "run")
      this.abort = this.provider.completion(this)
    if (this.state == "tool_call")
      this.handleToolCall()
    if (this.state == "idle")
      this._fin()
    this.triggerSave()

    return this._promise
  }
  
  next() {
    if (this.state == "idle") this.updateState("run")
    return this.resume()
  }
  backToIdle() {
    this.updateState("idle")
    this.triggerSave()
    if (this.unfinishedDispatches.some(a => a[1]))
      this.next()
    else
      this._fin()
  }

  providerStreamToken(token: StreamToken) {
    this.tokenCache.push(token)
    this.client.emit("token", token)
    this.event.emit("token", token)
    this.sync()
  }

  _generateMetadataFor(_message: any): Meta {
    return {} as any
  }
  
  appendMessage(message: ProviderMessage, meta: any = {}) {
    transcript(this, message)
    const msg = {
      data: message,
      meta: Object.assign(this._generateMetadataFor(message), meta)
    }
    this.context.push(msg)
    this.event.emit("appendMessage", msg)
    this.sync(true)
    return msg
  }
  async providerMessage(message: ProviderMessage, finish_reason: FinishReason) {
    const msg = this.appendMessage(message)
    await this.event.emit("providerMessage", msg)
    this.abort = null
    this.tokenCache.length = 0
    if (finish_reason == "tool_calls") {
      this.updateState("tool_call")
      this.resume()
    }
    else this.backToIdle()
  }

  providerGetMessages() {
    return this.context.map(a => a.data)
  }
  providerGetProps(): ProviderProps {
    return Object.assign({}, this.props, {
      tool_choice: this.toolChoices
    })
  }
  providerGetTools() {
    return this.tools.map(a => this.manager.app.tool.get(a)).filter(Boolean)
      .map(a => a!.description())
  }

  fork<T extends AgentSession>(type: (id: string) => T, id: string) {
    const inst = type(id)
    inst.init(this.provider)
    inst.props = this.props
    for (const msg of this.context)
      inst.appendMessage(msg.data)
    return inst
  }

  primary<T>(clazz: new (...args: any[]) => T): T {
    return [...this.modules.values()].find(a => a instanceof clazz) as T
  }
  moduleDef(rec: Record<string, (as: AgentSession) => AgentSessionModule<any>>) {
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

  copyTo(target: AgentSession<any, any, any>) {
    target.init(this.provider)
    target.tools = this.tools.concat()
    for (const m of this.context) {
      target.appendMessage(m.data, m.meta)
    }
  }

  finishToolCallsWithEmpty() {
    const last = this.context.findLast(a => a.data.role == "assistant")
    if (!last) return
    const { tool_calls } = last.data as AssistantMessage
    if (tool_calls && tool_calls.length != 0) {
      const meta = last.meta as any
      const dir = meta.tool_calls ??= {}

      for (const {id} of tool_calls) {
        if (dir[id]?.finished) continue
        this.completeToolCall(id, "", dir)
      }
    }
  }

  last(role: string) {
    return this.context.findLast(a => a.data.role == role)
  }

  since(msg: Message<any> | undefined) {
    if (!msg) return this.context.concat()
    return this.context.slice(this.context.indexOf(msg))
  }

  private _begin() {
    if (this._resolve) return
    this._promise = new Promise(res => this._resolve = res)
  }

  private _fin() {
    if (!this._resolve) return
    this._resolve()
    this._resolve = null
  }

  private handleToolCall() {
    const last = this.context.findLast(a => a.data.role == "assistant")
    if (!last) return
    const { tool_calls } = last.data as AssistantMessage
    if (tool_calls && tool_calls.length != 0) {
      const meta = last.meta as any
      const dir = meta.tool_calls ??= {}

      for (const {id, function: {name, arguments: args_str}} of tool_calls) {
        this.processToolCall(id, name, args_str, dir)
      }
    }
  }

  private processToolCall(id: string, name: string, args_str: string, dir: any) {
    if (dir[id]?.finished) return
    const tool = this.manager.app.tool.get(name)
    if (!tool) {
      console.warn("Unknown tool: ", name)
      return
    }
    dir[id] ??= {}
    try {
      const args = JSON.parse(args_str)
      try {
        if (!Object.hasOwn(dir[id], "data")) {
          dir[id].data = tool.init(this, args)
          this.sync();
        }
        (async () => {
          try {
            const data = dir[id].data
            const ret = await tool.resume(this, args, data)
            const result = tool.result(this, args, data, ret)
            this.completeToolCall(id, result, dir)
          } catch (e) {
            console.error(e)
            this.completeToolCall(id, "Error: " + String(e), dir)
          }
        })()
      } catch (e) {
            console.error(e)
        this.completeToolCall(id, "Error: " + String(e), dir)
      }
    } catch (e) {
      console.error(e)
      this.completeToolCall(id, "Error while JSON parsing: " + e, dir)
    }
  }

  private completeToolCall(id: string, content: string, dir: any) {
    this.appendMessage({
      role: "tool",
      tool_call_id: id,
      content
    })
    dir[id] ??= {}
    delete dir[id].data
    dir[id].finished = true
    this.sync();
    if (this.checkAllToolCallsFinished()) {
      this.updateState("run")
      this.resume()
    }
  }

  private checkAllToolCallsFinished() {
    const last = this.context.findLast(a => a.data.role == "assistant")
    if (!last) return true
    const { tool_calls } = last.data as AssistantMessage
    if (!tool_calls || tool_calls.length == 0) return true
    const meta = last.meta as any
    const dir = meta.tool_calls ?? {}
    for (const {id} of tool_calls) {
      if (!dir[id] || !dir[id].finished) return false
    }
    return true
  }
}