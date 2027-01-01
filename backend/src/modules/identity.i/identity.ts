import { contentObject, ContextMessageInstruct, ContextMessageModelOutput } from "../../core/agent/message/message";
import { ServerApp } from "../../core/app";
import { Instance } from "../../core/inst";
import { InstanceModule } from "../../core/module";
import { loadPrompt } from "../../core/prompt";
import { ASMContext, ContextInjector, CTX } from "../context.as/context";
import { promptDef, PromptDef } from "../prompt.i/util";

const defaultConfig = {
  alter: "modules/identity.i/alter",
  template: "modules/identity.i/template",
  value: "",
  role: "assistant",
}

export const PROMPT_IDENTITY = "identity"

export class IMIdentity extends InstanceModule {
  prompt: PromptDef<typeof defaultConfig>

  constructor(protected inst: Instance, public id: string) {
    super(inst, id)

    this.prompt = promptDef(inst, PROMPT_IDENTITY, defaultConfig)
  }

  _injector?: ContextInjector

  type(): string {
    return "identity"
  }

  inject(): this {
    super.inject()

    const context = this.inst.agent.primary(ASMContext)
    if (!context) throw new Error("Required ASMContext but found nothing.")
    context.add(() => {
      const identity = this.prompt.get()
      if (!identity) return []
      return [new (identity.role == "assistant"? ContextMessageModelOutput: ContextMessageInstruct)().with({
        content: contentObject(loadPrompt(identity.template ?? defaultConfig.template)
          .replace("${prompt}", identity.value))
      })]
    }, CTX.mutable + 10, "identity")

    return this
  }

  detach(): void {
    this.inst.agent.primary(ASMContext)?.off(this._injector!)
    super.detach()
  }

  static register(_app: ServerApp) {
    InstanceModule.registry.set("identity", IMIdentity)
  }
}