/* eslint-disable @typescript-eslint/no-explicit-any -- 传输层承载任意 JSON 数据 */
import type { ServerMessage, ClientMessage, ClientBusI, EventsList, MethodsList, ClientBusRef } from "protocol";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/** 从协议中的 Bus 类型提取服务端下发的数据类型。 */
export type BusData<B extends ClientBusI> = B extends ClientBusI<infer Data, any, any, any> ? Data : never;

/** 客户端实际拿到的 Bus：协议接口里的 data 是服务端 setter，客户端改用只读属性。 */
export type ClientBusHandle<R extends ClientBusI> = Omit<R, "data"> & { readonly data: BusData<R> };

// ======================== 内部工具 ========================

type PendingCall = {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
};

/**
 * path 的稳定序列化 key。
 * 数组引用每次渲染都可能变化，但“内容”才是订阅身份。
 */
function pathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

// ======================== Client 类 ========================

export class Client {
  private ws: WebSocket;
  private readonly url: string;
  private busMap: Map<string, ClientBus> = new Map();
  /**
   * path -> 本地引用计数。
   *
   * 同一个 path 可能被多个组件同时使用（例如 Instance 和它打开的 Detail 窗口、
   * 多个窗口里展示同一个 module）。只有最后一个使用者释放后，才销毁 bus
   * 并通知服务端 detach；否则任意一个组件卸载都会清空共享的监听器，
   * 导致其他组件再也收不到事件。
   */
  private busRefs: Map<string, number> = new Map();
  /** path -> bus 出现/销毁的订阅者（useClientBus 通过 useSyncExternalStore 接入） */
  private busSubscribers: Map<string, Set<() => void>> = new Map();
  private calls: Map<string, PendingCall> = new Map();
  /** 连接建立前暂存的 invoke（attach/detach 由 onopen 按当前状态重放） */
  private messageQueue: string[] = [];
  /** 引用计数归零后延迟销毁的定时器，用于合并 StrictMode / 快速重挂载 */
  private teardownTimers: Map<string, number> = new Map();
  /** 断线期间被释放、需要重连后补发 detach 的 path */
  private offlineDetaches: Map<string, string[]> = new Map();
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private disposed = false;

  constructor(url: string) {
    this.url = url;
    this.ws = this.connect();
  }

  // ---------- 连接管理 ----------

  private connect(): WebSocket {
    const ws = new WebSocket(this.url);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;

      for (const data of this.messageQueue) ws.send(data);
      this.messageQueue.length = 0;

      // 初始连接/重连后，按当前本地状态重建服务端订阅。
      // 服务端 attach 是幂等的，重复发送只会补一次当前数据。
      for (const bus of this.busMap.values())
        ws.send(JSON.stringify({ type: "attach", path: bus.path }));
      for (const path of this.offlineDetaches.values())
        ws.send(JSON.stringify({ type: "detach", path }));
      this.offlineDetaches.clear();
    };

    ws.onmessage = (event: MessageEvent) => {
      if (this.ws !== ws) return;
      try {
        const msg: ServerMessage = JSON.parse(event.data);
        this._onMessage(msg);
      } catch (e) {
        console.error("Invalid message:", event.data, e);
      }
    };

    ws.onerror = (e) => console.error("WebSocket error", e);

    ws.onclose = () => {
      // 旧 socket 的 close 不应影响已经建立的新连接。
      if (this.disposed || this.ws !== ws) return;
      console.log("WebSocket closed, reconnecting...");
      // 已经发出去的调用不会再有响应，直接 reject，避免 Promise 永久挂起。
      this.rejectPendingCalls(new Error("WebSocket closed"));
      this.scheduleReconnect();
    };

    return ws;
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;

    const delay = Math.min(5000, 500 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectAttempts++;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      try {
        this.ws = this.connect();
      } catch (e) {
        console.error("WebSocket reconnect failed:", e);
        this.scheduleReconnect();
      }
    }, delay);
  }

  private rejectPendingCalls(reason: Error): void {
    for (const pending of this.calls.values()) pending.reject(reason);
    this.calls.clear();
    // 排队中的 invoke 对应的 Promise 已 reject，不能再重连后偷偷执行。
    this.messageQueue.length = 0;
  }

  /** 主动关闭客户端（停止重连并清理所有订阅）。 */
  close(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const timer of this.teardownTimers.values()) clearTimeout(timer);
    this.teardownTimers.clear();

    this.rejectPendingCalls(new Error("Client closed"));
    const keys = [...this.busMap.keys()];
    for (const bus of this.busMap.values()) bus._cleanup();
    this.busMap.clear();
    this.busRefs.clear();
    for (const key of keys) this.notifyBus(key);
    this.ws.close();
  }

  // ---------- 内部消息处理 ----------

  private _onMessage(msg: ServerMessage): void {
    // 处理远程调用结果
    if (msg.type === "result") {
      const { id, isError, error, data } = msg as any;
      const pending = this.calls.get(id);
      if (pending) {
        if (isError) pending.reject(error);
        else pending.resolve(data);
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

  // ---------- 发送消息 ----------

  /**
   * 发送消息。
   *
   * - OPEN：立即发送。
   * - CONNECTING：invoke 排队等 onopen；attach/detach 不排队，
   *   统一由 onopen 根据 busMap / offlineDetaches 重放，避免旧连接的消息
   *   在新连接上产生副作用。
   * - 其它状态：invoke 返回 false（调用方 reject），detach 记为待补发。
   */
  private _send(msg: ClientMessage): boolean {
    const state = this.ws.readyState;

    if (state === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }

    if (msg.type === "invoke" && state === WebSocket.CONNECTING) {
      this.messageQueue.push(JSON.stringify(msg));
      return true;
    }

    if (msg.type === "detach") {
      this.offlineDetaches.set(pathKey(msg.path), [...msg.path]);
    }

    return false;
  }

  // ---------- 内部工具方法 ----------

  private _getBus(path: string[]): ClientBus | undefined {
    return this.busMap.get(pathKey(path));
  }

  /**
   * 订阅某个 path 的 Bus 是否已经创建/销毁。
   * 不创建 Bus，也不发送任何消息，可安全地在 useSyncExternalStore 中使用。
   */
  subscribeBus(key: string, listener: () => void): () => void {
    let listeners = this.busSubscribers.get(key);
    if (!listeners) {
      listeners = new Set();
      this.busSubscribers.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.busSubscribers.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.busSubscribers.delete(key);
    };
  }

  /** 读取某个 path 当前的 Bus（不存在时返回 null）。 */
  peekBus(key: string): ClientBus | null {
    return this.busMap.get(key) ?? null;
  }

  private notifyBus(key: string): void {
    const listeners = this.busSubscribers.get(key);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (e) {
        console.error("Client bus subscriber failed:", e);
      }
    }
  }

  // ---------- 公开 API ----------

  /**
   * 获取（或创建）指定路径的 Bus，并增加一次本地引用。
   *
   * 同一 path 会复用同一个 ClientBus 实例。调用方释放时必须调用 detach，
   * 最后一个引用释放后才会真正销毁 Bus 并通知服务端。
   */
  attach(path: string[]): ClientBus {
    const key = pathKey(path);
    let bus = this.busMap.get(key);

    if (!bus) {
      bus = new ClientBus(this, path);
      this.busMap.set(key, bus);
      this.busRefs.set(key, 0);
      this.notifyBus(key);
      // 连接尚未建立时不入队：onopen 会按 busMap 统一重放。
      this._send({ type: "attach", path: bus.path });
    } else {
      // 上一个使用者在同一帧内释放（StrictMode / 关窗后立刻重开）：
      // 取消延迟销毁，继续复用原 bus 和它的监听器。
      const timer = this.teardownTimers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.teardownTimers.delete(key);
      }
    }

    this.busRefs.set(key, (this.busRefs.get(key) ?? 0) + 1);
    // 断线期间释放过、重连前又被重新订阅：不需要再补发 detach。
    this.offlineDetaches.delete(key);
    return bus;
  }

  /**
   * 释放一次对指定路径的引用。
   * 只有引用计数归零时，才清理 Bus 并发送 detach。
   */
  detach(path: string[]): void {
    const key = pathKey(path);
    const bus = this.busMap.get(key);
    if (!bus) return;

    const current = this.busRefs.get(key) ?? 0;
    if (current <= 0) return;

    const refs = current - 1;
    this.busRefs.set(key, refs);
    if (refs > 0) return;

    // 延迟一个宏任务再销毁：
    // - React StrictMode 会在同一个 commit 内先 cleanup 再 setup；
    // - 关闭窗口后立刻重新打开也经常发生在同一帧。
    // 期间如果重新 attach，就复用原 bus，避免清空监听器、丢缓存和重复拉数据。
    const timer = window.setTimeout(() => {
      this.teardownTimers.delete(key);
      if ((this.busRefs.get(key) ?? 0) > 0) return;
      if (this.busMap.get(key) !== bus) return;

      this.busMap.delete(key);
      this.busRefs.delete(key);
      this.notifyBus(key);
      bus._cleanup();
      this._send({ type: "detach", path: bus.path });
    }, 0);
    this.teardownTimers.set(key, timer);
  }

  /**
   * 调用远程方法（客户端调用服务端）。
   * 返回 Promise，解析为远程方法的返回值。
   */
  invoke(path: string[], name: string, args: any[]): Promise<any> {
    const id = Math.random().toString(36).substring(2) + Date.now().toString(36);
    return new Promise((resolve, reject) => {
      // 先登记再发送，避免响应先于登记到达。
      this.calls.set(id, { resolve, reject });
      const ok = this._send({ type: "invoke", id, path: [...path], name, args });
      if (!ok) {
        this.calls.delete(id);
        reject(new Error("WebSocket is not connected"));
      }
    });
  }
}

// ======================== ClientBus 类 ========================

export class ClientBus<Data = any, Events extends EventsList = {}, ServerMethods extends MethodsList = {}, ClientMethods extends MethodsList = {}> implements ClientBusI<Data, Events, ServerMethods, ClientMethods> {
  public readonly path: string[];
  public handlers: Record<string, (...args: any[]) => any | Promise<any>> = {};
  private client: Client;
  private _data: Data = null as any;
  private _eventListeners: Map<string, ((...args: any[]) => void)[]> = new Map();
  private _dataListeners: ((data: Data) => void)[] = [];

  constructor(client: Client, path: string[]) {
    this.client = client;
    // 复制一份，避免调用方复用/修改原数组导致订阅 key 变化。
    this.path = [...path];
  }

  child<T extends ClientBusI>(_name: string): T {
    throw new Error("This is clientside!")
  }

  // ---------- 事件监听 ----------

  emit<K extends keyof Events>(_event: K, ..._args: Events[K]): void {
    throw new Error("This is clientside!")
  }

  /**
   * 监听服务端推送的事件。
   * @param event 事件名称
   * @param callback 回调函数，参数为事件携带的数据
   */
  on<K extends keyof Events>(event: K, callback: (...args: Events[K]) => void): () => void;
  on(event: string, callback: (...args: any[]) => void): () => void {
    if (!this._eventListeners.has(event)) {
      this._eventListeners.set(event, []);
    }
    this._eventListeners.get(event)!.push(callback);

    return () => {
      const list = this._eventListeners.get(event);
      if (!list) return;
      const index = list.indexOf(callback);
      if (index !== -1) list.splice(index, 1);
      if (list.length === 0) this._eventListeners.delete(event);
    };
  }

  /**
   * 监听服务端推送的数据更新。
   * 如果当前已有缓存数据，会立即调用回调。
   */
  onData(callback: (data: Data) => void): () => void;
  onData(callback: (data: any) => void): () => void {
    this._dataListeners.push(callback);
    if (this._data !== null && this._data !== undefined) {
      try {
        callback(this._data);
      } catch (e) {
        console.error("ClientBus onData listener failed:", e);
      }
    }
    return () => {
      const index = this._dataListeners.indexOf(callback);
      if (index !== -1) this._dataListeners.splice(index, 1);
    };
  }

  // ---------- 方法调用 ----------

  /** 调用远程方法（服务端）。 */
  invoke<K extends keyof ServerMethods>(method: K, ...args: Parameters<ServerMethods[K]>): ReturnType<ServerMethods[K]>;
  invoke(method: string, ...args: any[]): Promise<any> {
    return this.client.invoke(this.path, method, args);
  }

  /** 注册本地方法，供服务端调用。 */
  func<K extends keyof ClientMethods>(method: K, cb: ClientMethods[K]): void;
  func(method: string, handler: (...args: any[]) => any | Promise<any>): void {
    this.handlers[method] = handler;
  }

  push(_data: Data): void {
    throw new Error("This is clientside!")
  }
  sync(): void {}
  handle<K extends keyof ServerMethods>(_method: K, _cb: ServerMethods[K]): void {
    throw new Error("This is clientside!")
  }
  call<K extends keyof ClientMethods>(_method: K, ..._args: Parameters<ClientMethods[K]>): ReturnType<ClientMethods[K]> {
    throw new Error("This is clientside!")
  }

  // ---------- 数据访问 ----------

  /** 获取当前缓存的数据。 */
  get data(): any {
    return this._data;
  }

  // ---------- 分离 ----------

  /**
   * 释放一次对此 Bus 的引用。
   * 通过 useClientBus 使用时不需要手动调用（Hook 卸载时会自动释放）。
   */
  detach(): void {
    this.client.detach(this.path);
  }
  remove(): void {}

  // ---------- 内部方法（供 Client 调用） ----------

  _emitEvent(event: string, args: any[]): void {
    const listeners = this._eventListeners.get(event);
    if (!listeners || listeners.length === 0) return;
    // 复制一份再遍历：回调内部可能退订/新增监听器。
    for (const cb of [...listeners]) {
      try {
        cb(...args);
      } catch (e) {
        // 一个组件抛错不应该影响同一事件的其他监听者。
        console.error(`ClientBus listener for "${event}" failed:`, e);
      }
    }
  }

  _updateData(data: Data): void {
    this._data = data;
    for (const cb of [...this._dataListeners]) {
      try {
        cb(data);
      } catch (e) {
        console.error("ClientBus data listener failed:", e);
      }
    }
  }

  _cleanup(): void {
    this._eventListeners.clear();
    this._dataListeners = [];
    this.handlers = {};
    this._data = null as any;
  }
}

// ======================== 全局单例 ========================

let clientInstance: Client | null = null;

/** 获取全局单例客户端（连接至 `/api/ws`） */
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

/**
 * React Hook – 自动 attach/detach 指定路径的 Bus。
 *
 * 多个组件可以同时使用同一个 path（例如 Instance 和 Detail 窗口），
 * 内部通过引用计数共享同一个 ClientBus，只有最后一个组件卸载时才 detach。
 *
 * @param path 路径数组（如 `['app', 'users']`）
 * @param defaultData 该路径数据到达前的默认值
 * @returns `[ClientBus | null, Data]`
 */
export function useClientBus<R extends ClientBusI>(path: ClientBusRef<R>, defaultData: BusData<R>): [ClientBusHandle<R> | null, BusData<R>] {
  // 调用方经常直接传字面量或每次渲染新建的数组（例如从服务端 modules 数据里取 path）。
  // 若直接依赖 path 引用，父组件每次重渲染都会 detach + attach，既会清空监听器，
  // 也会和同一 path 的其他使用者互相影响。这里用内容序列化后的 key 作为订阅身份。
  const key = pathKey(path);
  const client = getClient();

  // Bus 放在外部 store 里：先订阅它的创建/销毁，再在 effect 里 attach。
  // 这样不需要在 effect 里 setState，也不会因 path 引用变化而重建订阅。
  const subscribe = useCallback(
    (onStoreChange: () => void) => client.subscribeBus(key, onStoreChange),
    [client, key],
  );
  const bus = useSyncExternalStore(
    subscribe,
    () => client.peekBus(key),
    () => null,
  );

  // 数据也按 key 存放：path 变化时在渲染期直接回退到新的 defaultData，
  // 不需要在 effect 里 setData，也不会出现“旧数据 + 新 bus”的中间帧。
  const [dataState, setDataState] = useState<{ key: string; data: BusData<R> }>(() => ({
    key,
    data: defaultData,
  }));
  const data = dataState.key === key ? dataState.data : defaultData;

  useEffect(() => {
    const attachedBus = client.attach(path);
    const remove = attachedBus.onData((value) => {
      setDataState((prev) =>
        prev.key === key && Object.is(prev.data, value) ? prev : { key, data: value },
      );
    });

    return () => {
      remove();
      client.detach(attachedBus.path);
    };
    // 只依赖序列化后的 key：path/defaultData 的引用变化不应触发重新订阅。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return [bus as any as ClientBusHandle<R>, data];
}
