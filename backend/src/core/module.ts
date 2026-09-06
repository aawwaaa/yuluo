import { AgentSession } from "./agent";
import { Instance } from "./inst";

export class AgentSessionModule<Data> {
  static registry: Map<string, new (session: AgentSession, id: string) => AgentSessionModule<any>> = new Map()

  constructor(protected session: AgentSession, public id: string) {
    this.attach()
  }
  type() { return "default" }

  attach() {}

  init(..._args: any[]) {
    this.session.modules.set(this.id, this)
  }

  load(_data: Data) {}
  save(): Data { return {} as Data }
}

export class InstanceModule {
  static registry: Map<string, new (inst: Instance, id: string) => InstanceModule> = new Map()

  constructor(protected inst: Instance, public id: string) {
    this.attach()
  }
  type() { return "default" }

  attach() {}
  init(..._args: any[]) {

  }

  load() {}
  save() {}
}