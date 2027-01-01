import { AgentSession } from "./agent/agent";
import { Instance } from "./inst";

export class AgentSessionModule<Data> {
  static registry: Map<string, new (session: AgentSession, id: string) => AgentSessionModule<any>> = new Map()

  constructor(protected session: AgentSession, public id: string) {
  }
  type(): string { throw new Error("You forgot to override this!") }
  
  init(..._args: any[]) {
    this.session.modules.set(this.id, this)
    return this
  }

  detach() {}
  remove() {
    this.detach()
    this.session.modules.delete(this.id)
  }

  load(_data: Data) {}
  save(): Data { return {} as Data }

  inject() {
    return this
  }

  clientPath(): string[] | null { return null }
}

export class InstanceModule {
  static registry: Map<string, new (inst: Instance, id: string) => InstanceModule> = new Map()

  constructor(protected inst: Instance, public id: string) {
  }
  type(): string { throw new Error("You forgot to override this!") }

  init(..._args: any[]) {
    this.inst.modules.set(this.id, this)
    return this
  }

  detach() {}
  remove() {
    this.detach()
    this.inst.modules.delete(this.id)
  }

  load() {}
  save() {}
  
  inject() {
    return this
  }

  clientPath(): string[] | null { return null }
}