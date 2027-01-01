import { join } from "node:path"
import { ServerApp } from "./core/app"
import { OpenAIProvider } from "./core/impl/openai"
import express from "express"
import expressWs from "express-ws"
import { simpleTool } from "./core/tool"
import { loadPrompt } from "./core/prompt"
import { datetimeid } from "./core/util"
import { ASMContext } from "./modules/context.as/context"
import { IMPrompt } from "./modules/prompt.i/prompt"
import { start } from "node:repl"
import { instLinghe } from "./inst/linghe"
import { IMIdentity } from "./modules/identity.i/identity"
import { IMEmotion } from "./modules/emotion.i/emotion"
import { IMMemory } from "./modules/memory.i/memory"
import { extractContext } from "./modules/memory.i/context"
import { ASMSOptimize } from "./modules/soptimize.as/soptimize"

const BASE_DIR = join(__dirname, "../data")

const app = new ServerApp({
  dataDir: BASE_DIR
})

const deepseek = app.provider.register("deepseek", new OpenAIProvider({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY
}, {
  model: "deepseek-flash",
  temperature: 0.8,
  thinking: { type: "disabled" },
  reasoning_effort: "high",
  max_tokens: 16384
}))

ASMContext.register(app)
ASMSOptimize.register(app)
IMPrompt.register(app)
IMIdentity.register(app)
IMEmotion.register(app)
IMMemory.register(app)

app.tool.register(simpleTool<{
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

async function main() {
  app.loadModule()

  const exp = express()
  expressWs(exp)

  exp.use("/api", app.api)
  exp.listen(5172, (e) => {
    if (e) console.error(e)
    else console.log("Listen 5172.")
  })

  const agent = app.agent.default("test")

  agent.init(deepseek)
  // agent.tools = [ testTool ]

  // agent.appendMessage({
  //   role: "user",
  //   content: "Call `test`"
  // })
  // await agent.next()

  // const inst = instLinghe(app, deepseek)

  app.inst.sync()

  const repl = start({
    prompt: "yuluo> "
  })
  // const m = inst.primary(IMMemory)
  Object.assign(repl.context, {
    agent
    // app, inst, IMPrompt, ASMContext, IMIdentity, IMEmotion, IMMemory, loadPrompt, m,
    // memt: async () => await m.createMemorize().promise,
    // memd: (id: string) => m.delete(id),
    // memc: async () => await m.createCompact(),
    // extractContext
  })
}

main()
console.log(datetimeid())