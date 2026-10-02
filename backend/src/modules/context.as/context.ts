import { AgentSession } from "../../core/agent";
import { ServerApp } from "../../core/app";
import { AgentSessionModule } from "../../core/module";

export type ContextInjector = (s: AgentSession) => object[] // raw message(without metadata)

const CONTEXT = "$ctx"

export class ASMContext extends AgentSessionModule<{}> {
  registry: [number, ContextInjector][] = []
  currentSegment: string = ""
  
  private _offs: (() => void)[]

  constructor(s: AgentSession, id: string) {
    super(s, id)
    this._offs = []

    this._offs.push(this.session.event.on("reset", () => {
      this.currentSegment = CONTEXT
      for (const [_, i] of this.registry) {
        for (const m of i(this.session)) this.session.appendMessage(m)
      }
      this.currentSegment = ""
    }))
    this._offs.push(this.session.event.on("appendMessage", (m) => {
      m.meta.segment = this.currentSegment
    }))
  }

  add(i: ContextInjector, pri: number) {
    this.registry.push([pri, i])
    this.registry.sort((a, b) => a[0] - b[0])
    return this
  }

  off(i: ContextInjector) {
    const index = this.registry.findIndex(a => a[1] == i)
    if (index == -1) return
    this.registry.splice(index, 1)
  }

  detach(): void {
    this._offs.forEach(f => f())
    super.detach()
  }

  pull() {
    return this.session.context.filter(a => (a.meta as any).segment != CONTEXT).map(a => a.data)
  }

  type(): string {
    return "context"
  }

  static register(_app: ServerApp) {
    AgentSessionModule.registry.set("context", ASMContext)
  }
}

export const CTX = {
  system_base: 0,

  immutable: 1000, // memory

  mutable: 2000, // soul, memory, ...
  
  context: 3000 // tool, abilities, ...
}