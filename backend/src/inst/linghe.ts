import { ServerApp } from "../core/app"
import { Instance } from "../core/inst"
import { loadPrompt } from "../core/prompt"
import { ServiceProvier } from "../core/provider"
import { ASMContext, CTX } from "../modules/context.as/context"
import { IMEmotion } from "../modules/emotion.i/emotion"
import { IMIdentity } from "../modules/identity.i/identity"
import { PROMPT_MEMORY } from "../modules/memory.i/memory"
import { IMPrompt } from "../modules/prompt.i/prompt"

function instConf(inst: Instance) {
  const id = inst.id
  inst.agent.moduleDef({
    "ctx": (a) => new ASMContext(a, "ctx").init()
  })
  inst.moduleDef({
    "prompt": (i) => new IMPrompt(i, "prompt").init(),
    "identity": (i) => new IMIdentity(i, "identity").init(),
    "emotion": (i) => new IMEmotion(i, "emotion").init()
  })
  inst.primary(IMPrompt)
    .default(PROMPT_MEMORY, {
      value: loadPrompt("inst/" + id + "/default/memory")
    })
  inst.primary(IMIdentity)
    .default(loadPrompt("inst/" + id + "/default/identity"), {})
  inst.primary(IMEmotion)
    .default("茫然，一丝迷茫，好奇，些许期待，激动")

  inst.agent.primary(ASMContext)
    .add(() => [{
      role: "system",
      content: loadPrompt("inst/" + id + "/system_base")
    }], CTX.system_base)
}


export function instLinghe(app: ServerApp, provider: ServiceProvier) {
  const inst = app.inst.loadOrCreate("linghe", (inst) => {
    inst.agent.init(provider)

    inst.agent.props.tempeature = 1.2
  })!
  instConf(inst)

  return inst
}