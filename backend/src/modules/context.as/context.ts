import { AgentSession } from "../../core/agent/agent";
import { ContextMessage, ContextMessageUser } from "../../core/agent/message/message";
import { ServerApp } from "../../core/app";
import { AgentSessionModule } from "../../core/module";

export type ContextInjector = (s: AgentSession) => ContextMessage[] // raw message(without metadata)

const CONTEXT = "$ctx"

type Persist = {
  currentSegment: string
  segments: string[]
}

export class ASMContext extends AgentSessionModule<Persist> {
  registry: [number, ContextInjector, string][] = []
  currentSegment: string = ""
  segments: string[] = []
  
  private _offs: (() => void)[]

  constructor(s: AgentSession, id: string) {
    super(s, id)
    this._offs = []

    this._offs.push(this.session.event.on("reset", () => {
      this.currentSegment = CONTEXT
      for (const [_, i, s] of this.registry) {
        for (const m of i(this.session)) this.session.appendMessage(m, {source: s})
      }
      this.currentSegment = ""
      this.segments = [CONTEXT, ""]
    }))
    this._offs.push(this.session.event.on("appendMessage", (m) => {
      m.meta.segment = this.currentSegment
    }))
  }

  add(i: ContextInjector, pri: number, name: string) {
    this.registry.push([pri, i, name])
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
    return this.session.context.filter(a => a.meta.segment != CONTEXT).concat()
  }

  type(): string {
    return "context"
  }

  filter(q: (segment: string, message: ContextMessage) => boolean): ContextMessage[] {
    return this.session.context.filter(a => q(a.meta.segment, a))
  }

  label(segment: string) {
    this.currentSegment = segment
    this.segments.push(segment)
    if (this.isClean()) return
    for (const m of this.session.context.slice(Math.max(0, 
      this.session.context.findLastIndex(a => a instanceof ContextMessageUser)
    ))) m.meta.segment = segment
  }

  after(segment: string, query: string) {
    const is = this.segments.indexOf(segment)
    const qs = this.segments.indexOf(query)
    return qs >= is
  }
  
  isClean() {
    return this.session.context.findIndex(a => a.meta.segment != CONTEXT) === -1
  }

  save(): Persist {
    return {segments: this.segments, currentSegment: this.currentSegment}
  }

  load({ segments, currentSegment }: Persist): void {
    this.segments = segments ?? [CONTEXT, ""]
    this.currentSegment = currentSegment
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