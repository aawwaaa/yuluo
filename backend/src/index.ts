import { join } from "node:path"
import { ServerApp } from "./core/app"
import { OpenAIProvider } from "./core/impl/openai"
import express from "express"
import expressWs from "express-ws"
import { simpleTool } from "./core/tool"
import { loadPrompt } from "./core/prompt"

const BASE_DIR = join(__dirname, "../data")

const app = new ServerApp({
  dataDir: BASE_DIR
})

const deepseek = app.provider.register("deepseek", new OpenAIProvider({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY
}, {
  model: "deepseek-v4-flash",
  tempeature: 0.8,
  thinking: { type: "enabled" },
  reasoning_effort: "high",
  max_tokens: 1024
}))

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
    inst.agent.appendMessage({
      role: "system",
      content: loadPrompt("agent/linghe/system_base")
    })

    inst.agent.props.tempeature = 1.2
  })
}

main()