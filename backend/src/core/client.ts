import WebSocket from "ws"
import type { ClientBusI, ClientMessage, EventsList, MethodsList, ServerMessage } from "protocol"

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
        console.log(e)
        this.sendMessage({
          type: "result", id,
          isError: true, error: String(e) + "\n\nStack: \n" + (e as any)?.stack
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
      a.detach(this)
      a.clients.delete(this)
      a.activeClient = null
    }
    this.websocket?.close()
    this.listeners.clear()

    clearInterval(this.timer)
  }

  attach(bus: ClientBus) {
    // 订阅是幂等的：客户端重连后会重新发送 attach，
    // 这里只补发一次当前数据，不重复累加引用（引用计数在客户端完成）。
    if (!this.listeners.has(bus)) {
      bus.activeClient = this
      bus.attach(this)
      bus.clients.add(this)
      this.listeners.add(bus)
    }
    bus.sync()
  }
  detach(bus: ClientBus) {
    // 未订阅的 detach 直接忽略，避免重连/重放的消息触发重复清理
    // （bus.detach() 可能被子类用作清理钩子）。
    if (!this.listeners.has(bus)) return
    this.listeners.delete(bus)
    bus.detach(this)
    bus.clients.delete(this)
    bus.activeClient = null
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

export class ClientBus<Data = any, Events extends EventsList = {}, ServerMethods extends MethodsList = {}, ClientMethods extends MethodsList = {}> implements ClientBusI<Data, Events, ServerMethods, ClientMethods> {
  path: string[] = []
  activeClient: Client | null = null
  clients: Set<Client> = new Set()
  _data: Data = null as any

  childs: Record<string, ClientBus> = {}
  parent: ClientBus | null = null

  handlers: Record<string, Function> = {}

  child<T extends ClientBusI = ClientBusI>(name: string): T {
    const bus = new ClientBus()
    this.childs[name] = bus
    bus.path = [...this.path, name]
    return bus as any as T
  }
  remove() {
    delete this.parent?.childs[this.path[this.path.length - 1]]
    this.clients.forEach(c => c.detach(this))
  }

  resolve(path: string[]): any {
    if (path.length == 0) return this
    return this.childs[path[0]]?.resolve(path.slice(1))
  }

  attach(client: Client) {
    client.data(this.path, this._data)
  }
  detach(_client: Client) {

  }

  emit<K extends keyof Events>(event: K, ...args: Events[K]): void;
  emit(event: string | number | Symbol, ...args: any) {
    this.clients.forEach(c => c.emit(this.path, event.toString(), args))
  }
  on<K extends keyof Events>(_event: K, _callback: (...args: Events[K]) => void): () => void {
    throw new Error("This is serverside!")
  }

  data(data: Data): void;
  data(data: any) {
    this._data = data
  }
  sync() {
    this.clients.forEach(c => c.data(this.path, this._data))
  }
  push(data: Data) {
    this.data(data)
    this.sync()
  }
  onData(_callback: (data: Data) => void): () => void {
    throw new Error("This is serverside!")
  }
  
  handle<K extends keyof ServerMethods>(method: K, cb: ServerMethods[K]): void;
  handle(method: string | number | Symbol, cb: (...args: any) => void | Promise<any | void>) {
    this.handlers[method.toString()] = cb
  }
  call<K extends keyof ClientMethods>(method: K, ...args: Parameters<ClientMethods[K]>): ReturnType<ClientMethods[K]>;
  call(method: string | number | Symbol, ...args: any): any {
    return this.activeClient?.call(this.path, method.toString(), args)
  }

  func<K extends keyof ClientMethods>(_method: K, _cb: ClientMethods[K]): void {
    throw new Error("This is serverside!")
  }
  invoke<K extends keyof ServerMethods>(_method: K, ..._args: Parameters<ServerMethods[K]>): ReturnType<ServerMethods[K]> {
    throw new Error("This is serverside!")
  }
}