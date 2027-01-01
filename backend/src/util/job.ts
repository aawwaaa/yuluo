import { AgentSession } from "../core/agent/agent"
import { AgentManager } from "../core/agent/manager"
import { contentObjectStringForm, ContextMessageModelOutput } from "../core/agent/message/message"
import { InstanceAgentSessionBase } from "../core/inst"
import { SystemRequestTriggerDispatch } from "../core/trigger"
import { datetimeidpath } from "../core/util"

export type AgentJobEnv = {
  manager: AgentManager
}

export type AgentJobData = {
  session: string,
  user: any,
  state: "wait" | "finish"
}

export class AgentJobFactory<J extends AgentJob<any, any, any, any>, D = J extends AgentJob<infer D, any, any, any>? D: never> {
  constructor(protected job: new (env: D, data?: AgentJobData) => J, public env: D) {}

  create(...args: Parameters<J["create"]>): J {
    const job = new this.job(this.env)
    job.create(...args)
    return job
  }

  load(data: AgentJobData | null) {
    if (!data) return null
    const job = new this.job(this.env, data)
    return job
  }
}

export abstract class AgentJob<E extends AgentJobEnv, T extends AgentSession, D, R> {
  constructor(protected env: E, protected d?: AgentJobData) {}

  session!: T
  data!: D

  promise?: Promise<R>

  abstract innerCreate(...args: any[]): [T, D];
  
  abstract innerResume(...args: any[]): Promise<R>;

  create(...args: Parameters<this["innerCreate"]>) {
    const [session, data] = this.innerCreate(...args)

    session.triggerSave()
    this.session = session
    this.data = data

    this.d = {
      session: session.id,
      user: data,
      state: "wait"
    }
  }

  resume(...args: Parameters<this["innerResume"]>): Promise<R> {
    if (!this.d) throw new Error("Couldn't resume a empty job.")
    if (this.d.state == "finish") throw new Error("Finished")
    if (this.promise) return this.promise
    const d = this.d
    return this.promise = new Promise(async (res, rej) => {
      try {
        this.session = this.env.manager.load(d.session) as T
        this.data = d.user
        res(await this.innerResume(...args))
      } catch (e) {
        rej(e)
        console.error("Error while resuming: ", e)
      }
      d.state = "finish"
      this.promise = void 0
    })
  }

  save(): AgentJobData {
    if (!this.d) throw new Error("Couldn't save a empty job.")
    return this.d
  }
  
}

export class InstanceForkOutputCaptureJob<S extends AgentSession, D = any, A extends any[] = [], P = string> extends AgentJob<AgentJobEnv & {
  cons: (id: string) => S,
  namespace: string,
  source: string,
  post: (str: string, job: InstanceForkOutputCaptureJob<S, D, A, P>, ...args: A) => Promise<P>
}, S, D, P> {
  innerCreate(s: InstanceAgentSessionBase<any, any>, prompt: string, id: string = "", data: D = void 0 as any): [S, D] {
    const session = this.env.cons(s.instance.namespace() + this.env.namespace + "/" + datetimeidpath() + (id? "." + id: ""))
    s.copyTo(session)
    session.finishToolCallsWithEmpty()
    session.toolChoices = "none"
    session.props.thinking = { type: "enabled" }
    session.dispatch(new SystemRequestTriggerDispatch(this.env.source, prompt))
    return [session, data]
  }
  async innerResume(...args: A): Promise<P> {
    await this.session.resume()
    const msg = contentObjectStringForm(this.session.last(ContextMessageModelOutput)?.content ?? "")
    return await this.env.post(msg, this, ...args)
  }
}

export class InstanceForkWithToolsOutputCaptureJob<S extends AgentSession, D = any, A extends any[] = [], P = string> extends AgentJob<AgentJobEnv & {
  cons: (id: string) => S,
  namespace: string,
  source: string,
  post: (str: string, job: InstanceForkWithToolsOutputCaptureJob<S, D, A, P>, ...args: A) => Promise<P>
}, S, D, P> {
  innerCreate(s: InstanceAgentSessionBase<any, any>, prompt: string, id: string = "", data: D = void 0 as any): [S, D] {
    const session = this.env.cons(s.instance.namespace() + this.env.namespace + "/" + datetimeidpath() + (id? "." + id: ""))
    s.copyTo(session)
    session.finishToolCallsWithEmpty()
    session.toolChoices = "auto"
    session.props.thinking = { type: "enabled" }
    session.dispatch(new SystemRequestTriggerDispatch(this.env.source, prompt))
    return [session, data]
  }
  async innerResume(...args: A): Promise<P> {
    await this.session.resume()
    const msg = contentObjectStringForm(this.session.last(ContextMessageModelOutput)?.content ?? "")
    return await this.env.post(msg, this, ...args)
  }
}