import { contentObject, ContextMessageInstruct } from "../core/agent/message/message"
import { ServerApp } from "../core/app"
import { Instance } from "../core/inst"
import { loadPrompt } from "../core/prompt"
import { ServiceProvider } from "../core/provider"
import { ASMContext, CTX } from "../modules/context.as/context"
import { IMEmotion } from "../modules/emotion.i/emotion"
import { IMIdentity } from "../modules/identity.i/identity"
import { IMMemory } from "../modules/memory.i/memory"
import { IMPrompt } from "../modules/prompt.i/prompt"
import { ASMSOptimize } from "../modules/soptimize.as/soptimize"

function instConf(inst: Instance) {
  const id = inst.id
  inst.agent.moduleDef({
    "soptimize": (a) => new ASMSOptimize(a, "soptimize").init(),
    "ctx": (a) => new ASMContext(a, "ctx").init()
  })
  inst.moduleDef({
    "prompt": (i) => new IMPrompt(i, "prompt").init(),
    "identity": (i) => new IMIdentity(i, "identity").init(),
    "emotion": (i) => new IMEmotion(i, "emotion").init(),
    "memory": (i) => new IMMemory(i, "memory").init()
  })
  inst.primary(IMPrompt)
  inst.primary(IMIdentity)
    .prompt.default({
      value: loadPrompt("inst/" + id + "/default/identity")
    })
  inst.primary(IMEmotion)
    .default("茫然，一丝迷茫，好奇，些许期待，不知道原因的激动")
  inst.primary(IMMemory)
    .config({
      k: 15.1,
      alpha: 4.1,

      recallGate: 10,
      maxActives: 5
    })
  inst.primary(IMMemory)
    .promptMemory.default({
      value: loadPrompt("inst/" + id + "/default/memory")
    })
  inst.primary(IMMemory)
    .promptCompact.default({})

  inst.agent.primary(ASMSOptimize).config({
    stop: "~~fin",
    tools: ["user"]
  })
  inst.agent.primary(ASMContext)
    .add(() => [new ContextMessageInstruct().with({
      content: contentObject(loadPrompt("inst/" + id + "/system_base"))
    })], CTX.system_base, "system_base")
}


export function instLinghe(app: ServerApp, provider: ServiceProvider) {
  const inst = app.inst.loadOrCreate("linghe", (inst) => {
    inst.agent.init(provider)

    inst.agent.props.temperature = 1.2
  })!
  instConf(inst)
  inst.sync()

  return inst
}