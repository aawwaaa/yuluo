import type { ClientBusIEmotion } from "protocol";
import { ServerApp } from "../../core/app";
import { DataFileHandle } from "../../core/data";
import { EventBus } from "../../core/event";
import { ensureInstanceAgentSession, Instance } from "../../core/inst";
import { InstanceModule } from "../../core/module";
import { simpleTool } from "../../core/tool";
import { ASMContext, CTX } from "../context.as/context";
import { contentObject, ContextMessageReminder } from "../../core/agent/message/message";

export class IMEmotion extends InstanceModule {
  event: EventBus<{
    changed: [string]
  }> = new EventBus()
  client: ClientBusIEmotion

  data: DataFileHandle<{
    current: string
  }>

  current: string = ""

  private _offs: (() => void)[] = []

  constructor(protected inst: Instance, public id: string) {
    super(inst, id)
    this.data = inst.data.file(id)
    this.client = inst.client.child<ClientBusIEmotion>(id)

    this._offs.push(this.inst.agent.event.on("reset", () => {
      this.inst.agent.tools.push(IMEmotion.toolExpress)
    }))
  }

  detach(): void {
    this._offs.forEach(f => f())
    super.detach()
  }

  default(emotion: string) {
    if (this.current == "") {
      this.update(emotion)
    }
  }

  update(emotion: string) {
    this.current = emotion
    this.event.emit("changed", emotion)
    // this.inst.info("Emotion changed: " + emotion)
    this.sync()
    this.save()
  }

  sync() {
    this.client.push({
      current: this.current
    })
  }

  load(): void {
    super.load()

    const d = this.data.load({
      current: ""
    })
    this.current = d.current

    this.sync()
  }

  save(): void {
    super.save()

    this.sync()

    this.data.save({
      current: this.current
    })
  }

  type(): string {
    return "emotion"
  }

  inject(): this {
    super.inject()
    const ctx = this.inst.agent.primary(ASMContext)
    if (ctx) {
      ctx.add(() => [new ContextMessageReminder("emotion.i", "emotion").with({
        content: contentObject("Current emotion: " + this.current)
      })], CTX.context, "emotion.i")
    }
    return this
  }

  clientPath(): string[] | null {
    return this.client.path
  }

  static toolExpress: string
  
  static register(app: ServerApp) {
    InstanceModule.registry.set("emotion", IMEmotion)
    IMEmotion.toolExpress = app.tool.register(simpleTool({
      name: "emote",
      description: "Express your emotion.",
      parameters: {
        type: "object",
        properties: {
          "value": { type: "string" }
        }
      }
    }, async (s, {value}) => {
      ensureInstanceAgentSession(s)

      const m = s.instance.primary(IMEmotion)
      if (!m) throw new Error("No module emotion.i found.")

      m.update(value)

      return "Finish."
    }))
  }
}