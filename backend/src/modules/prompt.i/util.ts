import { Instance } from "../../core/inst"
import { loadPrompt } from "../../core/prompt"
import { IMPrompt } from "./prompt"

export type PromptConfig = {
  alter: string, template: string, value: string,
}

export type PromptDef<C extends PromptConfig> = {
  default(config: Partial<C>): void
  get(): C
}

export function promptDef<C extends PromptConfig>(inst: Instance, name: string, conf: string | C): PromptDef<C> {
  const def = typeof(conf) == "string"? {
    alter: conf + "/alter",
    template: conf + "/template",
    value: loadPrompt(conf + "/default")
  }: conf
  return {
    default(config = def as C) {
      const prompt = inst.primary(IMPrompt)
      if (!prompt) throw new Error("Required IMPrompt but found nothing.")
      prompt.default(name, {
        ...def, ...config
      })
    },
    get() {
      const p = inst.primary(IMPrompt)?.of(name, def) ?? def
      return p as C
    },
  }
}