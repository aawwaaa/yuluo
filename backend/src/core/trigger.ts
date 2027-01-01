import { ContentObject } from "protocol"
import { contentObject, ContextMessage, ContextMessageModuleInput, ContextMessageUser } from "./agent/message/message"

export interface TriggerDispatch {
  messages(): ContextMessage[]
  nextRequired(): boolean
}

export class UserMessageTriggerDispatch implements TriggerDispatch {
  constructor(protected message: ContentObject) {}

  messages(): ContextMessage[] {
    return [new ContextMessageUser().with({
      content: contentObject("<user>\n",
        this.message,
        "\n</user>")
    })]
  }
  nextRequired(): boolean {
    return true
  }
}

export class SystemRequestTriggerDispatch implements TriggerDispatch {
  constructor(protected src: string, protected msg: string) {}


  messages(): ContextMessage[] {
    return [new ContextMessageModuleInput().with({
      source: this.src,
      content: contentObject(this.msg)
    })]
  }
  nextRequired(): boolean {
    return true
  }
}