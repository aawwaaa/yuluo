import WebSocket from "ws"

type ClientMessage = 
  | { type: "result", id: string, isError: true, error: any }
  | { type: "result", id: string, isError: false, data: any }
  | { type: "invoke", id: string, path: string[], name: string, args: any[] }
  | { type: "attach", path: string[] }
  | { type: "detach", path: string[] }

type ServerMessage =
  | { type: "event", path: string[], event: string, args: any[] }
  | { type: "data", path: string[], data: any}
  | { type: "result", id: string, isError: true, error: any }
  | { type: "result", id: string, isError: false, data: any }
  | { type: "call", id: string, path: string[], name: string, args: any[] }
  | { type: "ping" }

export class Client {
  websocket: WebSocket | null = null
  listeners: Set<ClientBus> = new Set()

  calls: Record<string, [resolve: Function, reject: Function]> = {}

  timer: NodeJS.Timeout

  constructor(ws: WebSocket, protected root: ClientBus) {
    this.replace(ws)

    this.timer = setInterval(() => {
      this?.sendMessage({ type: "ping"})
    }, 5000)
  }

  replace(ws: WebSocket) {
    this.websocket = ws

    this.websocket.on("message", (data, isBinary) => {
      if (!isBinary) this.onMessage(JSON.parse(data.toString()))
    })
  }

  async onMessage(msg: ClientMessage) {
    if (msg.type == "result") {
      const [res, rej] = this.calls[msg.id] ?? [() => void 0, () => void 0]
      if (msg.isError) rej(msg.error)
      else res(msg.data)
      delete this.calls[msg.id]
      return
    }
    if (msg.type == "invoke") {
      const bus = this.root.resolve(msg.path)
      const id = msg.id
      if (!bus) return this.sendMessage({
        type: "result", id,
        isError: true, error: "No bus with the path " + msg.path + " found."
      })
      if (!bus.handlers[msg.name]) return this.sendMessage({
        type: "result", id,
        isError: true, error: "No method named " + msg.name + " found."
      })
      try {
        this.sendMessage({
          type: "result", id,
          isError: false, data: await bus.handlers[msg.name](...msg.args)
        })
      } catch (e) {
        this.sendMessage({
          type: "result", id,
          isError: true, error: String(e)
        })
      }
      return
    }
    if (msg.type == "attach") {
      const bus = this.root.resolve(msg.path)
      if (bus) this.attach(bus)
      return
    }
    if (msg.type == "detach") {
      const bus = this.root.resolve(msg.path)
      if (bus) this.detach(bus)
      return
    }
  }

  close() {
    for (const a of this.listeners) {
      a.detach()
      a.client = null
    }
    this.websocket?.close()
    this.listeners.clear()

    clearInterval(this.timer)
  }

  attach(bus: ClientBus) {
    // 订阅是幂等的：客户端重连后会重新发送 attach，
    // 这里只补发一次当前数据，不重复累加引用（引用计数在客户端完成）。
    if (!this.listeners.has(bus)) {
      bus.client = this
      bus.attach()
      this.listeners.add(bus)
    }
    bus.sync()
  }
  detach(bus: ClientBus) {
    // 未订阅的 detach 直接忽略，避免重连/重放的消息触发重复清理
    // （bus.detach() 可能被子类用作清理钩子）。
    if (!this.listeners.has(bus)) return
    this.listeners.delete(bus)
    bus.detach()
    bus.client = null
  }

  sendMessage(msg: ServerMessage) {
    this.websocket?.send(JSON.stringify(msg))
  }

  emit(path: string[], event: string, args: any) {
    this.sendMessage({
      type: "event", path, event, args
    })
  }
  data(path: string[], data: any) {
    this.sendMessage({
      type: "data", path, data
    })
  }

  call(path: string[], name: string, args: any[]) {
    const id = Math.random().toString()
    this.sendMessage({
      type: "call", path, name, args, id
    })
    return new Promise((res, rej) => {
      this.calls[id] = [res, rej]
    })
  }
}

export class ClientBus<D = any> {
  path: string[] = []
  client: Client | null = null
  _data: D = null as any

  childs: Record<string, ClientBus> = {}
  parent: ClientBus | null = null

  handlers: Record<string, Function> = {}

  child(name: string) {
    const bus = new ClientBus()
    this.childs[name] = bus
    bus.path = [...this.path, name]
    return bus
  }
  remove() {
    delete this.parent?.childs[this.path[this.path.length - 1]]
    this.client?.detach(this)
  }

  resolve(path: string[]): ClientBus | null {
    if (path.length == 0) return this
    return this.childs[path[0]]?.resolve(path.slice(1))
  }

  attach() {
    this.client?.data(this.path, this._data)
  }
  detach() {

  }

  emit(event: string, ...args: any) {
    this.client?.emit(this.path, event, args)
  }

  data(data: any) {
    this._data = data
  }
  sync() {
    this.client?.data(this.path, this._data)
  }
  push(data: any) {
    this.data(data)
    this.sync()
  }
  
  handle(method: string, cb: (...args: any) => void | Promise<any | void>) {
    this.handlers[method] = cb
  }
  async call(method: string, ...args: any): Promise<any | void> {
    return this.client?.call(this.path, method, args)
  }
}