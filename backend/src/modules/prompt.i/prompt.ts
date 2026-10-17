import { AgentSession } from "../../core/agent"
import { ServerApp } from "../../core/app"
import { DataFileHandle, DataHandle } from "../../core/data"
import { EventBus } from "../../core/event"
import { ensureInstanceAgentSession, Instance } from "../../core/inst"
import { InstanceModule } from "../../core/module"
import { loadPrompt } from "../../core/prompt"
import { Tool } from "../../core/tool"
import { SystemRequestTriggerDispatch } from "../../core/trigger"
import { datetimeid } from "../../core/util"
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
      }], CTX.context)
    }
    return this
  }

  static toolInfluence: string

  static register(app: ServerApp) {
    InstanceModule.registry.set("prompt", IMPrompt)

    const cons = app.agent.register("prompt_as", IMPromptInfluenceAS)

    IMPrompt.toolInfluence = app.tool.register({
      description: () => ({
        name: "prompt_influence",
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
        ensureInstanceAgentSession(s)
        const m = s.instance.primary(IMPrompt)
        if (!m) throw new Error("No module prompt.i found.")
        const p = m.ofOrNull(id)
        if (!p) throw new Error("Prompt named " + id + " not found.")
        const agent = cons(s.instance.namespace() + "prompt/" + datetimeid() + "." + id)
        s.copyTo(agent)
        agent.finishToolCallsWithEmpty()
        agent.toolChoices = "none"
        agent.props.thinking = { type: "enabled" }
        agent.dispatch(new SystemRequestTriggerDispatch(
          "prompt_influence",
          loadPrompt(p.alter ?? "modules/prompt.i/alter").replace("${prompt}", p.value)))
        return agent.id
      },
      resume: async (s, {id}, sid) => {
        ensureInstanceAgentSession(s)
        const m = s.instance.primary(IMPrompt)
        if (!m) throw new Error("No module prompt.i found.")
        const p = m.ofOrNull(id)
        if (!p) throw new Error("Prompt named " + id + " not found.")
        const agent = s.instance.manager.app.agent.load(sid)
        await agent.resume()
        const msg = agent.context.findLast(m => m.data.role == "assistant")?.data.content as string
        m.alter(id, {
          ...p,
          value: msg
        })
        return "Finish."
      },
      result: (_1, _2, _3, ret) => ret
    } as Tool<{id: string, delta: string}, string, string>)
  }
  
}

function loadMarkdown(md: string): {d: string, meta: any} {
  const meta: any = {}
  const lines = md.split("\n")
  let l
  while (l = lines.shift()) {
    if (l == "---") break
    const [n, ...d] = l.split(": ")
    meta[n] = JSON.parse(d.join(": "))
  }
  return {d: lines.join("\n"), meta}
}

function saveMarkdown(d: string, meta: any) {
  const out = []
  for (const k in meta) {
    if (typeof(meta[k]) == "undefined") continue
    out.push(k + ": " + JSON.stringify(meta[k]))
  }
  out.push("---", d)
  return out.join("\n")
}

class IMPromptInfluenceAS extends AgentSession {
  type(): string {
    return "prompt_as"
  }
}