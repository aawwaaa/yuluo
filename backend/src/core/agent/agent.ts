import type { ClientBusIAgent, ContentObject } from "protocol";
import { EventBus } from "../event";
import { AgentSessionModule } from "../module";
import { FinishReason, ProviderMessage, ProviderProps, ServiceProvider, StreamToken } from "../provider";
import { transcript } from "../transcript";
import { TriggerDispatch } from "../trigger";
import { AgentManager } from "./manager";
import { contentObject, ContextMessage, ContextMessageInstruct, ContextMessageModelOutput, ContextMessageToolCall, ContextMessageUser, loadContextMessage, saveContextMessage } from "./message/message";
import { DefaultMessageMiddleware, MessageMiddleware } from "./message/middleware";

export type ModulePersist = {type: string, id: string, data: any}

export type AgentSessionBasePersist = {
  context: any
  provider: string,
  state: AgentState,
  props: ProviderProps,
  tools: string[],
  unfinishedDispatches: [messages: any, next: boolean][],

  modules: ModulePersist[]
}

export type AgentSessionBaseEvent = {
  state: [state: AgentState],
  token: [token: StreamToken],
  dispatch: [source: TriggerDispatch, res: { messages: ContextMessage[], prevent: boolean }],
  appendMessage: [message: ContextMessage],
  providerMessage: [message: ContextMessage[]],

  beforeCompletion: [], // before every completions, check if there's something to be proxied

  remove: [],

  resetPre: [],
  reset: []
}

export type AgentState = "idle" | "check" | "run" | "tool_call"

export class AgentSession<D extends AgentSessionBasePersist = AgentSessionBasePersist, Meta extends {} = {}, Event extends AgentSessionBaseEvent = AgentSessionBaseEvent> {
  // #region interface
  id: string
  constructor(public manager: AgentManager, id: string) {
    this.id = id
    this.client = manager.client.child<ClientBusIAgent>(id)
    manager.cache.set(id, new WeakRef(this))
    this.middlewares.push(new DefaultMessageMiddleware(manager.app.res.resolver))
    this.registerEvents()
  }
  // interface
  client: ClientBusIAgent
  event = new EventBus<Event>()

  // context & provider
  context: ContextMessage[] = []
  tokenCache: StreamToken[] = []
  provider!: ServiceProvider
  props!: ProviderProps
  middlewares: MessageMiddleware[] = [];
  get activeMiddleware() {return this.middlewares[this.middlewares.length - 1] }

  // tools
  tools: string[] = []
  toolChoices: ProviderProps["tool_choice"] = "auto"

  // dispatch
  unfinishedDispatches: [messages: ContextMessage[], next: boolean][] = []

  // host
  modules: Map<string, AgentSessionModule<any>> = new Map()
  unsolvedModules: ModulePersist[] = []

  // state
  state: AgentState = "idle"
  abort: AbortController | null = null
  private turn: Promise<void> | null = null
  private turnResolve: (() => void) | null = null
  private turnReject: ((reason?: unknown) => void) | null = null
  private completionTask: Promise<AgentState> | null = null
  private toolCallTask: Promise<void> | null = null

  // interface

  type() { return "default" }

  save(): D {
    return {
      context: saveContextMessage(this.context),
      provider: this.provider.id,
      state: this.state,
      props: this.props,
      tools: this.tools,
      unfinishedDispatches: this.unfinishedDispatches.map(([m, n]) => [saveContextMessage(m), n]),

      modules: this.saveModules()
    } as D
  }
  load(data: D) {
    this.context = loadContextMessage(data.context)
    this.provider = this.manager.app.provider.of(data.provider)
    this.state = data.state
    this.props = data.props
    this.tools = data.tools
    this.unfinishedDispatches = data.unfinishedDispatches.map(([m, n]) => [loadContextMessage(m), n])
    this.loadModules(data.modules)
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
    // 中止后 completion 的 promise 会 reject；这里兜底，避免无人 await 时出现 unhandled rejection
    this.turn?.catch(() => {})
    this.event.emit("remove")
    this.client.remove()
  }
  registerEvents() {
    this.client.handle("debug.next", async () => {
      await this.next()
    })
    this.client.handle("debug.resume", async () => {
      await this.resume()
    })
    this.client.handle("debug.reset", async () => {
      await this.reset()
    })
    this.client.handle("debug.appendMessage", async (role, msg) => {
      const m = {
        "assistant": (content: ContentObject) => new ContextMessageModelOutput().with({content}),
        "user": (content: ContentObject) => new ContextMessageUser().with({content}),
        "system": (content: ContentObject) => new ContextMessageInstruct().with({content}),
      }[role](msg)
      this.appendMessage(m)
    })

    this.event.on("reset", () => {
      this.handleReset()
    })
  }

  triggerSave() {
    this.manager.save(this)
  }

  sync(push: boolean = false) {
    this.client.data({
      state: this.state,
      context: this.context.map(a => a.object()),
      tokenCache: this.tokenCache,
      modules: Object.fromEntries([...this.modules.entries()]
        .map(a => [a[0], a[1].clientPath()]).filter(a => a[1]))
    })
    if (push) this.client.sync()
  }

  // #endregion
  // #region state
  
  async reset() {
    await this.event.emit("resetPre")
    await this.event.emit("reset")
    this.triggerSave()
  }
  handleReset() {
    this.tools = []
    this.context = []
    this.unfinishedDispatches = []
    this.updateState("idle")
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
    this.onStateChanged(state)
  }

  /**
   * 按当前状态重新触发状态机，并等待这一轮跑到 idle。
   * 同一个 turn 内重复调用会复用同一个 promise；上一轮结束后再调用会开新一轮。
   */
  resume(): Promise<void> {
    const turn = this.turn ??= new Promise<void>((resolve, reject) => {
      this.turnResolve = resolve
      this.turnReject = reject
    })
    // 让出一次微任务：等待此刻已排队的 dispatch 等状态迁移落地后，再按当前状态触发
    Promise.resolve()
      .then(() => this.onStateChanged(this.state))
      .catch(e => {
        console.error("[agent] turn failed:", e)
        this.settleTurn(e)
      })
    return turn
  }

  /**
   * 状态入口：
   * idle -> check: next()
   * check -> run: 有需要 resume 的内容；否则 -> idle
   * run -> completion；完成后有 tool_call -> tool_call，否则 -> check
   * tool_call -> 处理 tool call；所有均完成 -> check
   */
  protected onStateChanged(state: AgentState) {
    if (state == "check") {
      // 沿用原 drive 开头的行为：先落 dispatch，若还有未完成的 tool call 则先处理
      const hadPendingDispatch = this.unfinishedDispatches.length != 0
      this.flushDispatches()
      if (!this.checkAllToolCallsFinished()) {
        this.updateState("tool_call")
        return
      }
      if (hadPendingDispatch || this.hasContextAfterLastModelOutput()) {
        this.updateState("run")
      } else {
        this.updateState("idle")
        this.triggerSave()
      }
    } else if (state == "run") {
      this.startCompletion()
    } else if (state == "tool_call") {
      this.startToolCall()
    } else {
      this.settleTurn()
    }
  }

  /** 最后一次模型输出之后还有新上下文（用户输入、已完成的工具结果等）时，需要继续 completion */
  private hasContextAfterLastModelOutput() {
    const lastModelOutput = this.context.findLastIndex(a => a instanceof ContextMessageModelOutput)
    return lastModelOutput < this.context.length - 1
  }

  private settleTurn(error?: unknown) {
    const resolve = this.turnResolve
    const reject = this.turnReject
    this.turn = null
    this.turnResolve = null
    this.turnReject = null
    if (error !== undefined) reject?.(error)
    else resolve?.()
  }

  private startCompletion() {
    if (this.completionTask) return
    const task = this.doCompletion()
    this.completionTask = task
    task.then(
      (next) => {
        this.completionTask = null
        // completion 期间状态被外部改变（如 reset）时，不再覆盖新状态
        if (this.state != "run") {
          if (this.state == "idle") this.settleTurn()
          return
        }
        this.updateState(next)
      },
      (e) => {
        this.completionTask = null
        console.error("[agent] turn failed:", e)
        this.settleTurn(e)
      }
    )
  }

  private async doCompletion(): Promise<AgentState> {
    await this.event.emit("beforeCompletion")

    // provider
    const [controller, completion] = this.provider.completion(this)
    this.abort = controller
    try {
      const {message, finish_reason} = await completion
      const reason = await this.providerMessage(message, finish_reason)
      if (reason == "tool_calls" || !this.checkAllToolCallsFinished()) {
        return "tool_call"
      }
      return "check"
    } finally {
      this.abort = null
    }
  }

  private startToolCall() {
    if (this.toolCallTask) return
    const task = this.handleToolCall()
    this.toolCallTask = task
    task.then(
      () => {
        this.toolCallTask = null
        if (this.state == "tool_call") this.updateState("check")
        else if (this.state == "idle") this.settleTurn()
      },
      (e) => {
        this.toolCallTask = null
        console.error("[agent] turn failed:", e)
        this.settleTurn(e)
      }
    )
  }

  next(): Promise<void> {
    if (this.state == "idle") this.updateState("check")
    return this.resume()
  }

  // #endregion
  // #region context
  _generateMetadataFor(_message: ContextMessage): Meta {
    return {} as any
  }

  last(type: new () => ContextMessage) {
    return this.context.findLast(a => a instanceof type)
  }

  since(msg: ContextMessage | undefined) {
    if (!msg) return this.context.concat()
    const index = this.context.indexOf(msg)
    if (index == -1) return this.context.concat()
    return this.context.slice(index)
  }

  appendMessage(message: ContextMessage, meta: any = {}) {
    transcript(this, message)
    Object.assign(message.meta, this._generateMetadataFor(message), meta)
    this.context.push(message)
    this.event.emit("appendMessage", message)
    this.sync(true)
    return message
  }

  fork<T extends AgentSession>(type: (id: string) => T, id: string) {
    const inst = type(id)
    inst.init(this.provider)
    inst.props = this.props
    for (const msg of this.context)
      inst.appendMessage(msg.clone())
    return inst
  }

  copyTo(target: AgentSession<any, any, any>) {
    target.init(this.provider)
    target.tools = this.tools.concat()
    for (const m of this.context) {
      target.appendMessage(m.clone())
    }
  }
  // #endregion
  // #region dispatch
  /** 把等待中的 dispatch 落成 user 消息 */
  private flushDispatches() {
    if (this.unfinishedDispatches.length == 0) return
    for (const [messages] of this.unfinishedDispatches) {
      for (const msg of messages)
        this.appendMessage(msg)
    }
    this.unfinishedDispatches.length = 0
    this.triggerSave()
  }

  private async dispatchInner(trigger: TriggerDispatch) {
    const d = {messages: trigger.messages(), prevent: false}
    await this.event.emit("dispatch" as any, d)
    if (d.prevent) return
    const nextRequired = trigger.nextRequired()
    this.unfinishedDispatches.push([d.messages, nextRequired])
    this.triggerSave()
    if (this.state == "idle" && nextRequired) {
      this.updateState("check")
    }
  }

  dispatch(trigger: TriggerDispatch) {
    return this.dispatchInner(trigger)
  }

  // #endregion
  // #region client, stream
  providerStreamToken(token: StreamToken) {
    this.tokenCache.push(token)
    this.client.emit("token", token)
    this.event.emit("token", token)
    this.sync()
  }

  // #endregion
  // #region provider api
  protected processParsedMessage(message: ContextMessage[], reason: FinishReason): [ContextMessage[], FinishReason] {
    return [message, reason]
  }
  protected getProps(): ProviderProps {
    return Object.assign({}, this.props, {
      tool_choice: this.toolChoices
    })
  }

  async providerMessage(message: ProviderMessage, finish_reason: FinishReason) {
    const [msgs_raw, reason_raw] = this.activeMiddleware.parseProviderMessage([message], finish_reason)
    const [msgs, reason] = this.processParsedMessage(msgs_raw, reason_raw)
    await this.event.emit("providerMessage", msgs)
    msgs.forEach(a => this.appendMessage(a))
    this.tokenCache.length = 0
    return reason
  }

  providerGetContext() {
    return this.activeMiddleware.toProviderMessage(this.context, this.getProps())
  }
  providerGetTools() {
    return this.tools.map(a => this.manager.app.tool.get(a)).filter(Boolean)
      .map(a => a!.description())
  }
  // #endregion
  // #region host
  primary<T>(clazz: new (...args: any[]) => T): T {
    return [...this.modules.values()].find(a => a instanceof clazz) as T
  }
  moduleDef(rec: Record<string, (as: AgentSession) => AgentSessionModule<any>>) {
    const ks = [...this.modules.keys(), ...this.unsolvedModules.map(a => a.id)]
    for (const k of ks) {
      if (!Object.hasOwn(rec, k)) this.modules.get(k)?.remove()
    }
    const m = []
    for (const k of Object.keys(rec)) {
      if (!this.modules.has(k)) m.push(rec[k](this))
    }

    m.forEach(m => m.inject())
  }

  private saveModules(): ModulePersist[] {
    return [...this.modules.entries()].map(([id, m]) => ({
      type: m.type(), id, data: m.save()
    })).concat(this.unsolvedModules)
  }
  private loadModules(d: ModulePersist[]) {
    this.modules.clear()
    this.unsolvedModules = []
    for (const {type, id, data} of d) {
      const t = AgentSessionModule.registry.get(type)
      if (!t) {
        if (!this.modules.has(id))
          this.unsolvedModules.push({type, id, data})
        continue
      }
      const m = new t(this, id)
      this.modules.set(id, m)
      m.load(data)
    }
    for (const m of this.modules.values()) {
      m.inject()
    }
  }
  // #endregion
  // #region tools
  finishToolCallsWithEmpty() {
    const unfinished = this.context.filter(a => a instanceof ContextMessageToolCall).filter(a => a.state != "finish")
    unfinished.forEach(a => {
      a.state = "finish"
      a.content = contentObject()
    })
  }

  private async handleToolCall() {
    const unfinished = this.context.filter(a => a instanceof ContextMessageToolCall).filter(a => a.state != "finish")
    await Promise.all(unfinished.map(a => this.processToolCall(a)))
  }

  private async processToolCall(call: ContextMessageToolCall) {
    if (call.state == "finish") return
    const tool = this.manager.app.tool.get(call.tool.name)
    if (!tool) {
      console.warn("Unknown tool: ", call.tool.name)
      this.completeToolCall(call, contentObject("Error: unknown tool " + call.tool.name))
      return
    }
    try {
      const args = JSON.parse(call.tool.args)
      try {
        if (call.state == "wait") {
          call.internalState = tool.init(this, args)
          call.state = "run"
          this.sync();
        }
        const data = call.internalState
        const ret = await tool.resume(this, args, data)
        const result = tool.result(this, args, data, ret)
        this.completeToolCall(call, typeof(result) == "string"? contentObject(result): result)
      } catch (e) {
        console.error(e)
        this.completeToolCall(call, contentObject("Error: " + String(e)))
      }
    } catch (e) {
      console.error(e)
      this.completeToolCall(call, contentObject("Error while JSON parsing: " + e))
    }
  }

  private completeToolCall(call: ContextMessageToolCall, content: ContentObject) {
    call.state = "finish"
    call.content = content
    call.internalState = null
    this.sync();
  }

  private checkAllToolCallsFinished() {
    const unfinished = this.context.filter(a => a instanceof ContextMessageToolCall).filter(a => a.state != "finish")
    return unfinished.length == 0
  }
  //#endregion
}
