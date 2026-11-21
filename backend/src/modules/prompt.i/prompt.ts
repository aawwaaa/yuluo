import { AgentSession } from "../../core/agent"
import { ServerApp } from "../../core/app"
import { DataFileHandle, DataHandle } from "../../core/data"
import { EventBus } from "../../core/event"
import { ensureInstanceAgentSession, ensureInstanceAgentSessionBase, Instance, InstanceAgentSession } from "../../core/inst"
import { InstanceModule } from "../../core/module"
import { loadPrompt } from "../../core/prompt"
import { Tool } from "../../core/tool"
import { SystemRequestTriggerDispatch } from "../../core/trigger"
import { datetimeid } from "../../core/util"
import { AgentJob, AgentJobData, AgentJobEnv, AgentJobFactory, InstanceForkOutputCaptureJob } from "../../util/job"
import { loadMarkdown, saveMarkdown } from "../../util/markdown"
import { ASMContext, CTX } from "../context.as/context"

export type PromptData = {
  value: string,
  template?: string,
  alter?: string,
  [key: string]: any
}

export class IMPrompt extends InstanceModule {
  event: EventBus<{
    altered: [id: string, value: PromptData]
  }> = new EventBus()
  data: DataHandle

  moduleData: DataFileHandle<{
    prompts: string[],
    allowInfluence: boolean
  }>

  prompts: Map<string, DataFileHandle<string>> = new Map()
  allowInfluence: boolean = true

  private _offs: (() => void)[]

  constructor(protected inst: Instance, public id: string) {
    super(inst, id)
    this._offs = []

    this.data = this.inst.data.child(this.id)
    this.moduleData = this.data.file("_module")

    this._offs.push(this.inst.agent.event.on("reset", () => {
      if (this.allowInfluence)
        this.inst.agent.tools.push(IMPrompt.toolInfluence)
    }))
  }

  detach(): void {
    this._offs.forEach(f => f())
    super.detach()
  }

  ofOrNull(id: string): PromptData | null {
    if (!this.prompts.has(id)) return null
    const {d, meta} = loadMarkdown(this.prompts.get(id)!.load(""))
    return {value: d, ...meta}
  }

  of(id: string, def: PromptData): PromptData {
    if (!this.prompts.has(id)) this.alter(id, def)
    const {d, meta} = loadMarkdown(this.prompts.get(id)!.load(""))
    return {value: d, ...meta}
  }

  default(id: string, def: PromptData) {
    if (!this.prompts.has(id)) this.alter(id, def)
    return this
  }

  alter(id: string, data: PromptData) {
    const d = this.prompts.get(id) ?? this.data.raw(id + ".md")
    this.prompts.set(id, d)
    d.save(saveMarkdown(data.value, Object.assign({}, data, {
      value: void 0
    })))
    this.event.emit("altered", id, data)
    this.save()
  }

  load(): void {
    super.load()

    const d = this.moduleData.load({
      prompts: [],
      allowInfluence: true
    })
    this.allowInfluence = d.allowInfluence
    for (const k of d.prompts) {
      this.prompts.set(k, this.data.raw(k + ".md"))
    }
  }
  save(): void {
    this.moduleData.save({
      prompts: [...this.prompts.keys()],
      allowInfluence: this.allowInfluence
    })
  }

  type(): string {
    return "prompt"
  }

  inject(): this {
    super.inject()
    const ctx = this.inst.agent.primary(ASMContext)
    if (ctx) {
      ctx.add(() => [{
        role: "system",
        content: "<prompt.i>Possible prompts: " + [...this.prompts.keys()].map(a => "`" + a + "`").join(", ") + "</prompt.i>"
      }], CTX.context, "prompt.i")
    }
    return this
  }

  static toolInfluence: string

  static register(app: ServerApp) {
    InstanceModule.registry.set("prompt", IMPrompt)

    const cons = app.agent.register("prompt_as", IMPromptInfluenceAS)
    const factory = new AgentJobFactory(InstanceForkOutputCaptureJob<IMPromptInfluenceAS>, {
      manager: app.agent,
      cons,
      namespace: "prompt",
      source: "prompt_influence",
      post: async s => s
    })

    IMPrompt.toolInfluence = app.tool.register({
      description: () => ({
        name: "influence",
        description: "Make an influence to prompts.",
        parameters: {
          type: "object",
          properties: {
            "id": {
              type: "string",
              description: "ID of the prompt to be changed."
            },
            "delta": {
              type: "string",
              description: "Describe what would you like to change here."
            }
          }
        }
      }),
      init: (s, {id}) => {
        ensureInstanceAgentSessionBase(s)
        const m = s.instance.primary(IMPrompt)
        if (!m) throw new Error("No module prompt.i found.")
        const p = m.ofOrNull(id)
        if (!p) throw new Error("Prompt named " + id + " not found.")
        const j = factory.create(s,
          loadPrompt(p.alter ?? "modules/prompt.i/alter")
            .replace("${prompt}", p.value),
          id)
        s.instance.status("prompt", "Influencing " + id + "...", {
          type: "influence", id
        })
        return j.save()
      },
      resume: async (s, {id}, data) => {
        ensureInstanceAgentSessionBase(s)
        const m = s.instance.primary(IMPrompt)
        if (!m) throw new Error("No module prompt.i found.")
        const p = m.ofOrNull(id)
        if (!p) throw new Error("Prompt named " + id + " not found.")
        const j = factory.load(data)!
        m.alter(id, {
          ...p,
          value: await j.resume()
        })
        s.instance.statusClear()
        return "Finish."
      },
      result: (_1, _2, _3, ret) => ret
    } as Tool<{id: string, delta: string}, AgentJobData, string>)
  }
}

class IMPromptInfluenceAS extends AgentSession {
  type(): string {
    return "prompt_as"
  }
}