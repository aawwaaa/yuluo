import { TriggerDispatch } from "../../core/trigger";
import { IMEmotion } from "../emotion.i/emotion";
import { extractContext } from "./context";
import { IMMemory, Memory } from "./memory";

export async function imMemoryPassiveRecall(this: IMMemory) {
  const query = extractContext(this.inst)

  const emotion = this.inst.primary(IMEmotion).current ?? ""
  const result = await this.database.query(query, emotion, Date.now())

  const p = result.map(([cp, weight]) => [cp, this.passiveRecallCurve(weight)] as [string, number])
    .filter(([cp, _]) => !this.isAttached(cp))

  const temperature = 0 // TODO: recall tempeature

  for (const [cp, probability] of p) {
    const rand = IMMemory.sampleRecallRandom(temperature)

    const mem = this.get(cp)
    if (mem) {
      if (rand > 1 - probability) {
        const dispatch = new PassiveMemoryTriggerDispatch(mem, this)
        await this.inst.agent.dispatch(dispatch)
        this.database.enforce(cp, Date.now())
      }
    }
  }
}

class PassiveMemoryTriggerDispatch implements TriggerDispatch {
  data: string

  constructor(memory: Memory, module: IMMemory) {
    this.data = module.attachMemory(memory, "passive")
  }

  content(): string {
    return this.data
  }
  role(): string {
    return "user"
  }
  nextRequired(): boolean {
    return false
  }
}