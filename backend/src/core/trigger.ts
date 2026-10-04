export interface TriggerDispatch {
  content(): string
  role(): string
  nextRequired(): boolean
}

export class UserMessageTriggerDispatch implements TriggerDispatch {
  constructor(protected message: string) {}

  content(): string {
    return `<user>
${this.message}
</user>`
  }
  role(): string {
    return "user"
  }
  nextRequired(): boolean {
    return true
  }
}

export class SystemRequestTriggerDispatch implements TriggerDispatch {
  constructor(protected src: string, protected msg: string, protected r: string = "user") {}

  content(): string {
    return `<system src="${this.src}">\n` + this.msg
    + `\n</system>`
  }
  role(): string {
    return this.r
  }
  nextRequired(): boolean {
    return true
  }
}