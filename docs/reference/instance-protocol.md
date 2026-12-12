# Instance 协议参考

本文是 `client/` 与 yuluo 服务端之间、针对 Instance 的 wire 契约。类型源头是 `protocol/base.ts`，交互语义参考 `frontend/src/comps/Instance.tsx`；Rust 实现见 `client/src/client/protocol.rs` 与 `connection.rs`。

## 1. 传输与编码

- WebSocket 文本帧，内容为 JSON 对象。
- 顶层用 `type` 做 tag：`attach`、`detach`、`invoke`、`result`、`event`、`data`、`call`、`ping`。
- 字段命名：
  - 消息 tag 与 `type` 值使用小写：`"attach"`、`"result"`。
  - 数据字段使用 camelCase：`isError`、`statusData`。
  - Rust 侧用 `#[serde(tag = "type", rename_all = "lowercase")]` + 对 `is_error` 单独 rename。
- path 是字符串数组；Instance 为 `["inst", "<name>"]`。
- 没有 TLS/鉴权/自定义 header 的实现；URL 来自 `connection.url`。

## 2. 客户端 → 服务端

### 2.1 attach / detach

```json
{"type":"attach","path":["inst","linghe"]}
{"type":"detach","path":["inst","linghe"]}
```

- attach 后服务端推送该 path 的 data，并在变化时继续推送。
- 服务端 attach 幂等；客户端重连后会对所有 `attached` path 重发 attach。
- 客户端用 `ClientBus` 做引用计数：同一 path 只在首次 attach 时发送，最后一个 Bus 释放后才发送 detach；服务端 attach 仍然幂等。

### 2.2 invoke

```json
{"type":"invoke","id":"12345-0","path":["inst","linghe"],"name":"message","args":["hello"]}
```

- `id` 由客户端生成（进程号 + 原子自增），用于匹配 result。
- Instance 唯一使用的方法：
  - `name = "message"`
  - `args = [string]`（文本；允许空串）
- frontend 对应 `bus.invoke("message", value)`。

### 2.3 客户端主动回 result（响应服务端 call）

```json
{"type":"result","id":"<call id>","isError":false,"data":null}
{"type":"result","id":"<call id>","isError":true,"data":null,"error":"No handler"}
```

当前 Rust 客户端用 `ClientBus::func` / `func_async` 注册本地 handler；找不到 Bus 或方法时分别回复 `No bus found for path ...` / `No handler for method ...`。

## 3. 服务端 → 客户端

### 3.1 data

```json
{
  "type": "data",
  "path": ["inst", "linghe"],
  "data": {
    "agent": ["linghe"],
    "state": "run",
    "modules": {
      "emotion": ["emotion", ["inst", "linghe", "modules", "emotion"]]
    },
    "statusData": {"type": "think", "message": "整理今天的记忆", "meta": null}
  }
}
```

字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `agent` | `string[]` | 关联的 agent path；当前 Rust 只保存，未用（Detail 预留） |
| `state` | `"idle"` 或 `"run"` | Rust 用 `state != "idle"` 决定 Run/Idle；未知字符串按 Run |
| `modules` | `Record<string, [type, path]>` | key 是模块 id；Rust 反序列化为 `InstanceModuleRef(String, Vec<String>)`，未使用 |
| `statusData` | object 或 null | `type`、`message`、`meta`；Rust 只渲染 type/message，meta 未用 |

- data 是**整体替换**，不是字段合并。
- Rust 解析失败时保留上一次有效 `InstanceData`，只打日志。
- 未知字段通过 `#[serde(flatten)] extra` 保留但不使用。

### 3.2 event: message

```json
{
  "type": "event",
  "path": ["inst", "linghe"],
  "event": "message",
  "args": [{"role": "instance", "content": "你好"}]
}
```

- Instance 当前只处理 `event == "message"`。
- `args[0]` 是 `InstanceMessage`：`{ role: string, content: string }`。
- 只有完整消息，没有 token 流；顺序即到达顺序。
- 客户端不重放历史；重连后只会重新收到 data（若服务端如此实现），不会回放旧 message。

角色语义（frontend 与 Rust 的约定）：

| role | 渲染 |
| --- | --- |
| `user` | 右对齐主色气泡；与上一行同 role 时省略标签 |
| `instance` | 左对齐深色气泡；同上 |
| `info` | 无气泡、无标签，muted 小字 |
| 其他 | 左对齐深色气泡，标签显示原始 role 字符串 |

补充：

- Rust 将 `\r\n`/`\r` 规范化为 `\n`；不解析 Markdown。
- 空 content 仍生成一个空行/空气泡。
- 首行显示标签；连续同角色只显示一次；裁剪后新的首行会被补上标签。

### 3.3 result

```json
{"type":"result","id":"12345-0","isError":false,"data":null}
{"type":"result","id":"12345-0","isError":true,"error":"something failed"}
```

- Rust 用 `InvokeFuture` 接收结果：成功得到 `data`（缺失时为 `null`），失败得到 `error`。
- 带 tag 的失败（`invoke_tagged`）还会触发 `on_invoke_error`，用于额外的 UI 提示。
- 未匹配 id 的结果忽略。

### 3.4 call

```json
{"type":"call","id":"...","path":["inst","linghe"],"name":"someClientMethod","args":[]}
```

Rust 通过 `ClientBus::func` / `func_async` 注册的 handler 处理；找不到 Bus 或方法时回：

```json
{"type":"result","id":"...","isError":true,"data":null,"error":"No bus found for path ..."}
{"type":"result","id":"...","isError":true,"data":null,"error":"No handler for method ..."}
```

handler 的返回值作为 `result.data`，`Err(message)` 作为 `result.error`。

### 3.5 ping

```json
{"type":"ping"}
```

- 客户端只刷新 `last_seen`，不回包。
- WebSocket 层 Ping 会回 Pong（由 tungstenite 处理）。
- 客户端每 5s 检查一次，超过 15s 无任何入站消息就重连。

## 4. path 与 path_key

- 线上 path：`["inst", name]`。
- Rust 内部 `path_key = path.join(",")`，仅用于把 Bus 的事件/数据路由到 `InstanceView`。
- frontend 内部用 `JSON.stringify(path)`；两者不互通，也不需要互通（各用各的）。
- 由于 join(",") 的歧义，path 元素不要包含逗号。

## 5. 与 frontend 的对应

| frontend | Rust |
| --- | --- |
| `useClientBus(path)` / attach | `ClientHandle::attach(path)` → `ClientBus` |
| `bus.on("message", cb)` | `ClientBus::on("message", cb)` |
| `bus.invoke("message", value)` | `ClientBus::invoke("message", [text])` |
| data 默认值 `{agent:[],state:"idle",modules:{},statusData:null}` | `InstanceData::default()` |
| `state == "idle" ? "Idle" : "Run"` | `running = state != "idle"` |
| `statusData ? type·message : 不显示` | 同左 |
| 自动滚动 `scrollHeight - scrollTop - clientHeight < 50` | `content-height + content-y - height < 50px` |
| 模块容器（当前模块组件渲染空） | 主窗口不渲染 modules |
| Detail 打开新窗口 | 当前只显示“尚未实现” |

## 6. 兼容性/变更检查清单

修改协议字段或事件时：

- [ ] 先改 `protocol/`（前后端共享类型）。
- [ ] 更新 `client/src/client/protocol.rs` 的 serde 字段（注意 camelCase/默认值）。
- [ ] 更新 `events.rs::apply_data` / `handle_instance_event` 的消费逻辑，以及 `lifecycle.rs::new` 里的 Bus 监听注册。
- [ ] 如果是新事件：更新本文、`transport.md`、`instance-window.md`。
- [ ] 如果是新方法：用 `ClientBus::invoke` 调用，或在 Bus 上注册 handler（见 client-api.md）。
- [ ] 用 stub 或真实服务端做一次手工收发（development.md 第 7 节）。
- [ ] 检查 frontend 是否仍兼容（字段重命名/类型变化尤其重要）。

当前客户端只覆盖 Instance 子集；`ClientBusIAgent` 等其它协议类型未实现。
