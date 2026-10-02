import { join } from "node:path"
import { ServerApp } from "./core/app"
import { OpenAIProvider } from "./core/impl/openai"
import express from "express"
import expressWs from "express-ws"
import { simpleTool } from "./core/tool"
import { loadPrompt } from "./core/prompt"
import { datetimeid } from "./core/util"
import { Instance } from "./core/inst"
import { ASMContext } from "./modules/context.as/context"
import { IMPrompt } from "./modules/prompt.i/prompt"
import { start } from "node:repl"

const BASE_DIR = join(__dirname, "../data")

const app = new ServerApp({
  dataDir: BASE_DIR
})

const deepseek = app.provider.register("deepseek", new OpenAIProvider({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY
}, {
  model: "deepseek-flash",
  tempeature: 0.8,
  thinking: { type: "enabled" },
  reasoning_effort: "high",
  max_tokens: 2048
}))

ASMContext.register(app)
IMPrompt.register(app)

const testTool = app.tool.register(simpleTool<{
  test: string
}>({
  name: "test",
  parameters: {
    type: "object",
    properties: {
      "test": {
        type: "string",
        description: "String"
      }
    }
  }
}, async (_, {test}) => {
  console.log("Called: " + test)
  return ""
}))

// const sayTool = app.tool.register(simpleTool<{
//   words: string
// }>({
//   name: "say",
//   description: "Always returns empty.",
//   parameters: {
//     type: "object",
//     properties: {
//       "words": {
//         type: "string",
//         maxLength: 48
//       }
//     }
//   }
// }, async (agent, {words}) => {
//   console.log(agent.id, ": ", words)
//   return ""
// }))

function instConf(inst: Instance) {
  const id = inst.id
  inst.agent.moduleDef({
    "ctx": (a) => new ASMContext(a, "ctx").init()
  })
  inst.moduleDef({
    "prompt": (i) => new IMPrompt(i, "prompt").init()
  })
  const prompt = inst.primary(IMPrompt)
    .default("a", {
      value: "这只是测试数据而已"
    })

  inst.agent.primary(ASMContext)
    .add(() => [{
      role: "system",
      content: loadPrompt("inst/linghe/system_base")
    }], 0)
    .add(() => [{
      role: "assistant",
      content: loadPrompt("inst/linghe/soul")
    }], 100)
    .add(() => [{
      role: "system",
      content: "<prompt.i Available prompts: " + [...prompt.prompts.keys()].map(a => "`" + a + "`").join(", ") + "</prompt.i>"
    }], 200)
}

async function main() {
  app.loadModule()

  const exp = express()
  expressWs(exp)

  exp.use("/api", app.api)
  exp.listen(5172, (e) => {
    if (e) console.error(e)
    else console.log("Listen 5172.")
  })

  // const agent = app.agent.default("test")

  // agent.init(deepseek)
  // agent.tools = [ testTool ]

  // agent.appendMessage({
  //   role: "user",
  //   content: "Call `test`"
  // })
  // await agent.next()

  const inst = app.inst.loadOrCreate("linghe", (inst) => {
    inst.agent.init(deepseek)

    inst.agent.props.tempeature = 1.2
  })!
  instConf(inst)

  app.inst.sync()

  const repl = start({
    prompt: "yuluo> "
  })
  Object.assign(repl.context, {
    app, inst, IMPrompt, ASMContext, loadPrompt
  })
}

main()
console.log(datetimeid())