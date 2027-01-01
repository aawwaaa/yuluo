import { AgentSession } from "../../core/agent/agent";
import { contentObject, ContextMessage, ContextMessageModelOutput } from "../../core/agent/message/message";
import { DefaultMessageMiddleware, MessageMiddleware } from "../../core/agent/message/middleware";
import { ServerApp } from "../../core/app";
import { AgentSessionModule } from "../../core/module";
import { ProviderMessage, FinishReason, ProviderProps } from "../../core/provider";
import { ResResolver } from "../../core/resource/resource";
import { TriggerDispatch } from "../../core/trigger";

type Config = {
  stop: string | null,
  tools: null | (new (...args: any[]) => TriggerDispatch)[]
}

type Persist = {
  config: Config,
  toolsRequired: boolean
}

export class ASMSOptimize extends AgentSessionModule<Persist> implements MessageMiddleware {
  private _offs: (() => void)[]

  moduleConfig: Config = {
    stop: null,
    tools: null
  }

  toolsRequired: boolean = false
  resolver: ResResolver // dep: DefaultMessageMiddleware

  constructor(s: AgentSession, id: string) {
    super(s, id)
    this._offs = []
    this.resolver = s.manager.app.res.resolver
    this.session.event.on("dispatch", (src, _res) => {
      if (this.moduleConfig.tools?.find(a => src instanceof a))
        this.toolsRequired = true
    })
  }
  
  inject(): this {
    this.session.middlewares.push(this)
    return this
  }

  detach(): void {
    this._offs.forEach(f => f())
    const index = this.session.middlewares.indexOf(this)
    if (index !== -1) this.session.middlewares.splice(index, 1)
    super.detach()
  }

  type(): string {
    return "soptimize"
  }

  save(): Persist {
    return {config: this.moduleConfig, toolsRequired: this.toolsRequired}
  }

  load({config, toolsRequired}: Persist): void {
    this.moduleConfig = config
    this.toolsRequired = toolsRequired
  }

  config(cfg: Partial<Config>) {
    Object.assign(this.moduleConfig, cfg)
    return this
  }

  static register(_app: ServerApp) {
    AgentSessionModule.registry.set("soptimize", ASMSOptimize)
  }

  toProviderMessage(context: ContextMessage[], props: ProviderProps): [ProviderMessage[], ProviderProps] {
    const [ctx, s] = DefaultMessageMiddleware.prototype.toProviderMessage.call(this, context, props)
    const c = this.moduleConfig
    return [ctx, Object.assign(s, {
      stop: (s.stop ?? []).concat(c.stop? [c.stop]: []),
      tool_choice: this.toolsRequired? "required": s.tool_choice
    })]
  }
  parseProviderMessage(msgs: ProviderMessage[], reason: FinishReason): [ContextMessage[], FinishReason] {
    const [m, r] = DefaultMessageMiddleware.prototype.parseProviderMessage.call(this, msgs, reason)
    const c = this.moduleConfig
    if (reason == "stop" && c.stop) m.find(a => a instanceof ContextMessageModelOutput)!.with({
      content: contentObject(c.stop),
      valid: false
    })
    this.toolsRequired = false
    return [m, r]
  }
}