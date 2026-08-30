export interface TriggerDispatch {
  content(): string
  nextRequired(): boolean
}

export class UserMessageTriggerDispatch implements TriggerDispatch {
  constructor(protected message: string) {}

  content(): string {
    return `<user>
${this.message}
</user>`
  }
  nextRequired(): boolean {
    return true
  }
}