import { ServerApp } from "../../core/app"
import { ensureInstanceAgentSessionBase, ensureInstanceAgentSession } from "../../core/inst"
import { simpleTool } from "../../core/tool"
import { IMEmotion } from "../emotion.i/emotion"
import { IMMemory } from "./memory"

export type IMMemoryTools = {
  recall: string,
  mfetch: string,
  note: string,
  checkpoint: string
}

export function imMemoryRegisterTools(app: ServerApp) {
  return {
    recall: app.tool.register(simpleTool({
      name: "recall",
      description: "Query the memory.",
      parameters: {
        type: "object",
        properties: {
          "query": {
            type: "string",
            description: "String query."
          }
        },
        required: ["query"]
      }
    }, async (s, {query}) => {
      ensureInstanceAgentSessionBase(s)
      const m = s.instance.primary(IMMemory)
      if (!m) throw new Error("No module memory.i found.")
      return await toolRecall.call(m, query)
    })),
    
    mfetch: app.tool.register(simpleTool({
      name: "mfetch",
      description: "Fetch the memory detail.",
      parameters: {
        type: "object",
        properties: {
          "cp": {
            type: "string",
            description: "checkpoint"
          }
        },
        required: ["cp"]
      }
    }, async (s, {cp}) => {
      ensureInstanceAgentSessionBase(s)
      const m = s.instance.primary(IMMemory)
      if (!m) throw new Error("No module memory.i found.")
      return await toolMFetch.call(m, cp)
    })),

    note: app.tool.register(simpleTool({
      name: "note",
      description: "Write note.",
      parameters: {
        type: "object",
        properties: {
          "note": {
            type: "string",
            description: "Content."
          }
        },
        required: ["note"]
      }
    }, async (s, {note}) => {
      ensureInstanceAgentSession(s)
      const m = s.instance.primary(IMMemory)
      if (!m) throw new Error("No module memory.i found.")
      m.notes.push(note)
      m.save()
      return "Finish."
    })),

    checkpoint: app.tool.register({
      description: () => ({
        name: "checkpoint",
        description: "Create a memory checkpoint.",
        parameters: {}
      }), init: (s, _) => {
        ensureInstanceAgentSession(s)
        const m = s.instance.primary(IMMemory)
        if (!m) throw new Error("No module memory.i found.")
        return m.createMemorize().data.checkpoint
      }, resume: async (s, _, d) => {
        ensureInstanceAgentSession(s)
        const m = s.instance.primary(IMMemory)
        if (!m) throw new Error("No module memory.i found.")
        const j = m.proceedingMemorize[d]
        if (!j) throw new Error("Job not found.")
        await j.resume(m)
        return "Current checkpoint: " + d
      }, result: (_1, _2, _3, r) => r
  })
  }
}

async function toolRecall(this: IMMemory, query: string) {
  const emotion = this.inst.primary(IMEmotion).current ?? ""
  const result = await this.database.query(query, emotion, Date.now())

  const p = result.map(([cp, weight]) => [cp, this.passiveRecallCurve(weight)] as [string, number])

  // TODO: recall temperature
  const temperature = 0

  const t = Math.max(-1, Math.min(1, temperature))

  // 单调、无奇点、T=0 时精确等于 1
  //   T = -1 → scale = e^-4 ≈ 0.018  （接近确定性：按 probability 降序）
  //   T =  0 → scale = 1             （标准加权 Gumbel 排序）
  //   T = +1 → scale = e^4 ≈ 54.6    （接近均匀随机）
  // 想更陡就换 k，比如 k = 6 → e^6 ≈ 403
  const k = 4
  const scale = Math.exp(k * t)

  const ranked = p
    .map(([cp, probability]) => {
      const u = Math.random()
      const gumbel = -Math.log(-Math.log(u))
      const w = Math.max(probability, Number.EPSILON) // 防止 log(0)
      const score = Math.log(w) / scale + gumbel
      return { cp, probability, score }
    })
    .sort((a, b) => b.score - a.score)

  const output = []

  let budget = this.configData.recallGate
  for (const { cp, probability } of ranked) {
    const mem = this.get(cp)
    if (!mem) continue

    // 归一化，避免 passiveRecallCurve 返回值越界导致整轮空转
    const prob = Math.max(0, Math.min(1, probability))
    if (prob > budget) break
    budget -= prob

    this.database.enforce(cp, Date.now())

    output.push(this.attachMemory(mem))
  }

  return output.join("\n")
}

async function toolMFetch(this: IMMemory, cp: string): Promise<string> {
  const mem = this.get(cp)
  if (!mem) return "Not found."

  this.database.enforce(cp, Date.now())
  return this.attachMemory(mem) + "\n" + `<detail>\n${mem.detail}\n</detail>`
}
  