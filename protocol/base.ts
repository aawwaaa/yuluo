export type ClientMessage =
  | { type: "result", id: string, isError: true, error: any }
  | { type: "result", id: string, isError: false, data: any }
  | { type: "invoke", id: string, path: string[], name: string, args: any[] }
  | { type: "attach", path: string[] }
  | { type: "detach", path: string[] }

export type ServerMessage =
  | { type: "event", path: string[], event: string, args: any[] }
  | { type: "data", path: string[], data: any }
  | { type: "result", id: string, isError: true, error: any }
  | { type: "result", id: string, isError: false, data: any }
  | { type: "call", id: string, path: string[], name: string, args: any[] }
  | { type: "ping" }

export type EventsList = Record<string, any[]>
export type MethodsList = Record<string, (...args: any) => Promise<any>>

export type ClientBusRef<_Type> = string[];

export interface ClientBusI<Data = any, Events extends EventsList = {}, ServerMethods extends MethodsList = {}, ClientMethods extends MethodsList = {}> {
  path: ClientBusRef<this>;
  child<T extends ClientBusI>(name: string): T;
  remove(): void;
  data(data: Data): void;
  sync(): void;
  push(data: Data): void;

  emit<K extends keyof Events>(event: K, ...args: Events[K]): void;
  on<K extends keyof Events>(event: K, callback: (...args: Events[K]) => void): () => void;
  onData(callback: (data: Data) => void): () => void;

  handle<K extends keyof ServerMethods>(method: K, cb: ServerMethods[K]): void;
  func<K extends keyof ClientMethods>(method: K, cb: ClientMethods[K]): void;
  call<K extends keyof ClientMethods>(method: K, ...args: Parameters<ClientMethods[K]>): ReturnType<ClientMethods[K]>;
  invoke<K extends keyof ServerMethods>(method: K, ...args: Parameters<ServerMethods[K]>): ReturnType<ServerMethods[K]>;
}

export type ClientBusIAgentManager = ClientBusI<{
  actives: string[]
}>

export type InstanceStatusData = { type: string, message: string, meta: any } | null

export type InstanceMessage = {
  role: string,
  content: string
}

export type InstanceModuleRef = [type: string, path: ClientBusRef<any>]

export type ClientBusIInstance = ClientBusI<{
  agent: string[],
  state: "idle" | "run",
  modules: Record<string, InstanceModuleRef>,
  statusData: InstanceStatusData
}, {
  message: [message: InstanceMessage]
}, {
  message: (msg: string) => Promise<void>
}>

export type ClientBusIInstanceManager = ClientBusI<{
  instances: [name: string, path: ClientBusRef<ClientBusIInstance>][]
}>

type ContentPart = {
  type: "text";
  text: string;
} | {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "auto" | "low" | "high" | "original" | undefined;
  };
} | {
  type: "file";
  file_data?: string | undefined;
  filename?: string | undefined;
}

export type ClientBusIAgent = ClientBusI<{
  state: "idle" | "run" | "tool_call",
  context: {
    data: {
      role: "system";
      content: string;
      name?: string | undefined;
    } | {
      role: "user";
      content: string | ContentPart[];
      name?: string | undefined;
    } | {
      role: "assistant";
      content: string | null;
      name?: string | undefined;
      reasoning_content?: string | null | undefined;
      prefix?: boolean | undefined;
      tool_calls?: {
        id: string;
        type: "function";
        function: {
          name: string;
          arguments: string;
        };
      }[] | undefined;
    } | {
      role: "tool";
      content: string | ContentPart[];
      tool_call_id: string;
    },
    meta: any
  }[],
  tokenCache: { type: "think" | "content" | "tool", content: string }[],
  modules: Record<string, ClientBusRef<any>>
}, {
  token: [{
    type: "tool" | "think" | "content";
    content: string;
}]
}, {
  "debug.next": () => Promise<void>,
  "debug.resume": () => Promise<void>,
  "debug.reset": () => Promise<void>,
  "debug.appendMessage": (msg: any) => Promise<void>,
}, {}>