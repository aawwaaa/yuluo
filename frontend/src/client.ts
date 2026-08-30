// ======================== 消息类型定义 ========================

export type ClientMessage =
  | { type: "result"; id: string; isError: true; error: any }
  | { type: "result"; id: string; isError: false; data: any }
  | { type: "invoke"; id: string; path: string[]; name: string; args: any[] }
  | { type: "attach"; path: string[] }
  | { type: "detach"; path: string[] };

export type ServerMessage =
  | { type: "event"; path: string[]; event: string; args: any[] }
  | { type: "data"; path: string[]; data: any }
  | { type: "result"; id: string; isError: true; error: any }
  | { type: "result"; id: string; isError: false; data: any }
  | { type: "call"; id: string; path: string[]; name: string; args: any[] };

// ======================== Client 类 ========================

export class Client {
  private ws: WebSocket;
  private busMap: Map<string, ClientBus> = new Map();
  private calls: Map<string, { resolve: (value: any) => void; reject: (reason?: any) => void }> = new Map();

  messageQueue: string[] = []

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onopen = () => {
      for (const queue of this.messageQueue)
        this.ws.send(queue)
      this.messageQueue.length = 0
    }
    this.ws.onmessage = (event: MessageEvent) => {
      try {
        const msg: ServerMessage = JSON.parse(event.data);
        this._onMessage(msg);
      } catch (e) {
        console.error("Invalid message:", event.data, e);
      }
    };
    this.ws.onerror = (e) => console.error("WebSocket error", e);
    this.ws.onclose = () => console.log("WebSocket closed");
  }

  // ---------- 内部消息处理 ----------
  private _onMessage(msg: ServerMessage): void {
    // 处理远程调用结果
    if (msg.type === "result") {
      const { id, isError, error, data } = msg as any;
      const pending = this.calls.get(id);
      if (pending) {
        isError ? pending.reject(error) : pending.resolve(data);
        this.calls.delete(id);
      }
      return;
    }

    // 处理服务端事件推送
    if (msg.type === "event") {
      const { path, event, args } = msg;
      const bus = this._getBus(path);
      if (bus) bus._emitEvent(event, args);
      return;
    }

    // 处理服务端数据更新
    if (msg.type === "data") {
      const { path, data } = msg;
      const bus = this._getBus(path);
      if (bus) bus._updateData(data);
      return;
    }

    // 处理服务端调用本地方法 (call)
    if (msg.type === "call") {
      const { id, path, name, args } = msg;
      const bus = this._getBus(path);
      if (!bus) {
        this._send({
          type: "result",
          id,
          isError: true,
          error: `No bus found for path ${path.join("/")}`,
        });
        return;
      }
      const handler = bus.handlers[name];
      if (!handler) {
        this._send({
          type: "result",
          id,
          isError: true,
          error: `No handler for method "${name}"`,
        });
        return;
      }
      // 执行本地处理器并返回结果
      Promise.resolve(handler(...args))
        .then((result) => {
          this._send({ type: "result", id, isError: false, data: result });
        })
        .catch((err) => {
          this._send({ type: "result", id, isError: true, error: String(err) });
        });
      return;
    }
  }

  // ---------- 发送消息（仅 ClientMessage 类型） ----------
  private _send(msg: ClientMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else {
      this.messageQueue.push(JSON.stringify(msg))
      // console.warn("WebSocket not open, message dropped:", msg);
    }
  }

  // ---------- 内部工具方法 ----------
  private _getBus(path: string[]): ClientBus | undefined {
    return this.busMap.get(JSON.stringify(path));
  }

  private _getOrCreateBus(path: string[]): ClientBus {
    const key = JSON.stringify(path);
    let bus = this.busMap.get(key);
    if (!bus) {
      bus = new ClientBus(this, path);
      this.busMap.set(key, bus);
    }
    return bus;
  }

  // ---------- 公开 API ----------
  /**
   * 附加（订阅）到指定路径，返回对应的 ClientBus 实例。
   * 发送 `attach` 消息到服务端。
   */
  attach(path: string[]): ClientBus {
    const bus = this._getOrCreateBus(path);
    this._send({ type: "attach", path });
    return bus;
  }

  /**
   * 分离（取消订阅）指定路径，移除对应的 Bus 并清理监听器。
   * 发送 `detach` 消息到服务端。
   */
  detach(path: string[]): void {
    const bus = this._getBus(path);
    if (bus) {
      bus._cleanup();
      this.busMap.delete(JSON.stringify(path));
    }
    this._send({ type: "detach", path });
  }

  /**
   * 调用远程方法（客户端调用服务端）。
   * 返回 Promise，解析为远程方法的返回值。
   */
  invoke(path: string[], name: string, args: any[]): Promise<any> {
    const id = Math.random().toString(36).substring(2) + Date.now().toString(36);
    this._send({ type: "invoke", id, path, name, args });
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
    });
  }
}

// ======================== ClientBus 类 ========================

export class ClientBus {
  public readonly path: string[];
  public handlers: Record<string, (...args: any[]) => any | Promise<any>> = {};
  private _data: any = null;
  private _eventListeners: Map<string, ((...args: any[]) => void)[]> = new Map();
  private _dataListeners: ((data: any) => void)[] = [];

  constructor(private client: Client, path: string[]) {
    this.path = path;
  }

  // ---------- 事件监听 ----------
  /**
   * 监听服务端推送的事件。
   * @param event 事件名称
   * @param callback 回调函数，参数为事件携带的数据
   */
  on(event: string, callback: (...args: any[]) => void): () => void {
    if (!this._eventListeners.has(event)) {
      this._eventListeners.set(event, []);
    }
    this._eventListeners.get(event)!.push(callback);

    return () => {
      const list = this._eventListeners.get(event)
      if (!list) return
      const index = list.indexOf(callback)
      if (index !== -1)
        list.splice(index, 1)
    }
  }

  /**
   * 监听服务端推送的数据更新。
   * 如果当前已有缓存数据，会立即调用回调。
   */
  onData(callback: (data: any) => void): () => void {
    this._dataListeners.push(callback);
    if (this._data !== null && this._data !== undefined) {
      callback(this._data);
    }
    return () => {
      const index = this._dataListeners.indexOf(callback)
      if (index !== -1)
        this._dataListeners.splice(index, 1)
    }
  }

  // ---------- 方法调用 ----------
  /**
   * 调用远程方法（服务端）。
   */
  invoke(method: string, ...args: any[]): Promise<any> {
    return this.client.invoke(this.path, method, args);
  }

  /**
   * 注册本地方法，供服务端调用。
   */
  handle(method: string, handler: (...args: any[]) => any | Promise<any>): void {
    this.handlers[method] = handler;
  }

  // ---------- 数据访问 ----------
  /**
   * 获取当前缓存的数据。
   */
  get data(): any {
    return this._data;
  }

  // ---------- 分离 ----------
  /**
   * 分离此 Bus，取消订阅并清理所有监听器。
   */
  detach(): void {
    this.client.detach(this.path);
  }

  // ---------- 内部方法（供 Client 调用） ----------
  _emitEvent(event: string, args: any[]): void {
    const listeners = this._eventListeners.get(event);
    if (listeners) {
      listeners.forEach((cb) => cb(...args));
    }
  }

  _updateData(data: any): void {
    this._data = data;
    this._dataListeners.forEach((cb) => cb(data));
  }

  _cleanup(): void {
    this._eventListeners.clear();
    this._dataListeners = [];
    this.handlers = {};
  }
}


// ======================== 全局单例 ========================

let clientInstance: Client | null = null;

/**
 * 获取全局单例客户端（连接至 `/api/ws`）
 */
export function getClient(): Client {
  if (!clientInstance) {
    const url = window.location.origin + "/api/ws";
    clientInstance = new Client(url);
  }
  return clientInstance;
}

// 也可直接导出单例实例（懒加载）
export const defaultClient = getClient();

// ======================== React Hook ========================

import { useEffect, useState } from "react";

/**
 * React Hook – 自动 attach/detach 指定路径的 Bus。
 * 当组件挂载时 attach，卸载时 detach。
 * 如果 `path` 发生变化，会先 detach 旧路径，再 attach 新路径。
 *
 * @param path 路径数组（如 `['app', 'users']`）
 * @returns 对应的 ClientBus 实例，或 `null`（初次渲染时可能为 null，但很快会更新）
 */
export function useClientBus<T>(path: string[], defaultData: T): [ClientBus | null, T] {
  const [bus, setBus] = useState<ClientBus | null>(null);
  const [data, setData] = useState<T>(defaultData);

  useEffect(() => {
    const client = getClient();
    const attachedBus = client.attach(path);
    setBus(attachedBus);

    const remove = attachedBus.onData(setData)

    return () => {
      remove()
      client.detach(path);
      setBus(null);
      setData(defaultData)
    };
  }, [path, setData]); // 依赖 path，建议传入稳定的数组（如常量或 useMemo）

  return [bus, data];
}