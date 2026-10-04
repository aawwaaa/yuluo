import { ServerApp } from "../../core/app";
import { InstanceModule } from "../../core/module";
import { loadPrompt } from "../../core/prompt";
import { ASMContext, ContextInjector, CTX } from "../context.as/context";
import { IMPrompt } from "../prompt.i/prompt";

const defaultConfig = {
  alter: "modules/identity.i/alter",
  template: "modules/identity.i/template",
  role: "assistant"
}

export const PROMPT_IDENTITY = "identity"

export class IMIdentity extends InstanceModule {
  _injector?: ContextInjector

  type(): string {
    return "identity"
  }

  default(value: string, cfg: Partial<typeof defaultConfig> = defaultConfig) {
    const prompt = this.inst.primary(IMPrompt)
    if (!prompt) throw new Error("Required IMPrompt but found nothing.")
    prompt.default(PROMPT_IDENTITY, {
      value, ...defaultConfig, ...cfg
    })
  }

  inject(): this {
    super.inject()

    const context = this.inst.agent.primary(ASMContext)
    if (!context) throw new Error("Required ASMContext but found nothing.")
    context.add(() => {
      const prompt = this.inst.primary(IMPrompt)
      if (!prompt) return []
      const identity = prompt.ofOrNull(PROMPT_IDENTITY)
      if (!identity) return []
      return [{
        role: identity.role ?? "assistant",
        content: loadPrompt(identity.template ?? defaultConfig.template)
          .replace("${prompt}", identity.value)
      }]
    }, CTX.mutable + 10)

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