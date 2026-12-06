# WebSocket、协议与事件桥

本文说明 `client/` 中网络层如何工作：订阅、调用、重连、心跳、错误如何到达 UI。协议字段的完整定义见 [instance-protocol.md](../reference/instance-protocol.md)。

实现位置：

- `src/client/connection.rs`：tokio 任务、WS、重连、心跳、`ClientHandle`、`ClientEvent`
- `src/client/protocol.rs`：`ClientMessage`、`ServerMessage`、`InstanceData` 等
- `src/windows/instance/mod.rs`：消费 `ClientEvent` 的 UI 控制器
- `src/main.rs`：创建 channel、runtime、client 任务

## 1. 线程与通道

```text
UI 线程                                      tokio 线程
────────                                     ──────────
ClientHandle::attach/detach/invoke
   │ UnboundedSender<Command>
   └──────────────────────────────────────▶  client::connection::run
                                                │
                                                │  std::sync::mpsc::Sender<ClientEvent>
   ┌────────────────────────────────────────────┘
   ▼  std::sync::mpsc::Receiver<ClientEvent>
33ms Slint Timer 轮询 → InstanceView::handle_client_event
```

- **命令通道**：tokio `unbounded_channel<Command>`；UI 线程不阻塞。
- **事件通道**：`std::sync::mpsc::channel<ClientEvent>`；网络任务使用 `send` 不会阻塞，接收端由 UI Timer 轮询。
- 没有使用 `slint::invoke_from_event_loop`；这是与设计稿的差异。33ms 的延迟对聊天消息足够，且实现简单。
- 事件通道是 unbounded 的；正常情况下消息量小。若未来出现 token 级高频事件，应改成有界通道/批处理。

## 2. 线上消息

消息统一是 WebSocket 文本帧，JSON 对象，`type` 字段做 tag：

```json
{"type":"attach","path":["inst","linghe"]}
{"type":"invoke","id":"...","path":["inst","linghe"],"name":"message","args":["hello"]}
{"type":"data","path":["inst","linghe"],"data":{ }}
{"type":"event","path":["inst","linghe"],"event":"message","args":[{"role":"instance","content":"hi"}]}
{"type":"ping"}
```

Rust 侧的 serde 细节：

- `#[serde(tag = "type", rename_all = "lowercase")]`：`"attach"`、`"result"` 等。
- `isError` 用 `#[serde(rename = "isError")]` 单独映射；不能只写 `is_error`。
- `ServerMessage::Result` 的 `isError` 默认 false，`data/error` 默认 `None`（兼容只带一个字段的结果）。
- `InstanceData` 使用 `rename_all = "camelCase"`：`statusData`、`agent`、`modules` 等。

协议参考文档会给出每个消息的字段表与完整示例。

## 3. 订阅模型

实现：client 任务内的 `attached: Vec<Vec<String>>`。

- `ClientHandle::attach(path)` → `Command::Attach`：
  - 未出现过则 push 到 `attached`，并向服务端发送 `attach`（如果已连接）。
  - 已存在则去重，不重复发送。
- `ClientHandle::detach(path)` → 从 `attached` 移除，并发送 `detach`（如果已连接）。
- 每次 WebSocket 连接成功（首次或重连）后，会把当前 `attached` 全部重发一遍；服务端 attach 是幂等的。
- 断线期间的 attach/detach 只更新本地 `attached`；重连时自然重放。
- UI 侧按 `path_key` 过滤 `ClientEvent`；`path_key = path.join(",")`，只在本地使用。

与 frontend 的差异：

- 没有 `Bus` 对象、没有引用计数、没有延迟 250ms 的 teardown。当前只有一个窗口/一个订阅，所以直接用一个集合。
- 没有“多个组件共享同一 path”的语义；如果以后增加 Detail 窗口，需要重新引入引用计数或 refcount 包装层，否则任一窗口 detach 会影响另一个。

### path_key 的边界

`path.join(",")` 简单，但路径元素如果本身含逗号，可能和另一条路径冲突（例如 `["a,b"]` 和 `["a","b"]`）。当前 Instance path 固定为 `["inst", name]`，name 通常不含逗号；新增 path 时注意这个限制，或改用 `serde_json::to_string(path)` 作 key（frontend 使用 `JSON.stringify`）。

## 4. RPC（invoke / result / call）

### 客户端发起 invoke

```rust
ClientHandle::invoke(path, "message", vec![Value::String(text)], Some("send"))
```

- client 任务生成 `id`（进程号 + 原子自增），发送 `{"type":"invoke",...}`。
- `pending: HashMap<id, Option<tag>>` 保存 tag；tag 只用于把失败结果路由回 UI。
- 服务端返回 `result`：
  - `isError == true` 且该 id 有 tag → 发 `ClientEvent::InvokeError { tag, message }`；
  - 成功 → 仅从 pending 删除，**data 被丢弃**；
  - 未知 id（没有 pending）忽略。
- 当前唯一的 tag 是 `"send"`；UI 只在收到该 tag 的错误时恢复草稿/显示错误。
- 没有把成功结果返回给调用方的机制。如果未来需要返回值（例如 `memory.get`），需要扩展 `Command`/oneshot 或新的 `ClientEvent`。

### 失败路径

- 离线阶段收到 invoke：在任务循环顶部排空命令时立即发送 `InvokeError`，文案 `"WebSocket is not connected"`，不排队。更精确地说：任务刚启动、或者连接失败后的退避等待期间到达的 invoke 会走这条路径；如果 invoke 恰好落在 `connect_async` 拨号过程中，它会留在命令通道里，等连接成功后按正常 invoke 发送。与 frontend 的“CONNECTING 阶段统一排队”不完全相同。
- 发送过程中 socket 出错/断开：跳出连接循环；此时 `pending` 中所有带 tag 的调用都会收到 `InvokeError`，文案是断开原因（如 `"发送 invoke 失败"`、`"WebSocket 错误：..."`、`"心跳超时"`）。
- UI 收到错误后：如果输入框为空，恢复 `last_sent`；显示 3 秒错误行。若用户已经输入了新内容，则不覆盖。

### 服务端发起 call

`ServerMessage::Call` 当前一律回复：

```json
{"type":"result","id":"<原 id>","isError":true,"data":null,"error":"No handler"}
```

没有本地 handler 注册表。frontend 的 `bus.func` 能力在 Rust 侧尚未实现。若后端未来的功能依赖客户端回调，需要先补这一层。

## 5. 连接生命周期、心跳与重连

### 连接建立

1. 任务循环先排空离线命令（attach/detach 更新集合，invoke 立即失败）。
2. `connect_async(url)`。
3. 成功：`attempt = 0`，向 UI 发 `Connected`，发送当前 `attached` 的全部 attach。
4. 失败：向 UI 发 `Disconnected(错误)`，指数退避后重试。

### 退避

- 连接失败：`attempt += 1`（上限 10），`delay = min(500 * 2^attempt, 5000)ms`。
  - 实际序列：约 1s、2s、4s、5s、5s……
- 已建立的连接断开：固定等待 500ms 后回到循环重连。
- `connection.auto_reconnect` 配置当前**未使用**；总是重连。

### 心跳

- 每 5s 检查一次 `last_seen`。
- 超过 15s 没有任何入站消息 → 认为连接失效，跳出循环并重连。
- 以下都会刷新 `last_seen`：文本消息（data/event/result/call/ping JSON）、WS Ping/Pong、其它 WS 消息。
- 收到 WS Ping 会回 Pong；收到 JSON `{"type":"ping"}` 只刷新时间，不回包（与 frontend 一致）。

### 断开清理

- 跳出连接循环后：
  - 遍历 `pending`，为带 tag 的调用发送 `InvokeError`；
  - 发送 `Disconnected(reason)`；
  - 如果命令通道已关闭 → 任务结束；否则 500ms 后重连。
- 不清理 `attached`；重连时重放。
- UI 保留已有对话行与当前数据；不会清空。

### 错误字符串

UI 日志/错误可能看到以下来源：

| 字符串 | 来源 |
| --- | --- |
| `WebSocket is not connected` | 离线 invoke |
| `发送 attach/detach/invoke 失败` | 写 socket 失败导致断开 |
| `WebSocket 错误：...` | tungstenite 错误 |
| `服务端关闭连接` | 收到 Close |
| `心跳超时` | 15s 无入站消息 |
| `connection closed` | 正常 EOF |
| `无法解析服务端消息：...` | JSON 反序列化失败（只日志，不断开） |

## 6. UI 事件桥

`ClientEvent` 定义在 `connection.rs`：

| 事件 | 负载 | UI 处理 |
| --- | --- | --- |
| `Connected` | — | 打印“已连接实例服务” |
| `Disconnected(String)` | 原因 | 打印“实例服务断开：...” |
| `Data { key, data }` | path_key + JSON | 匹配 path_key 后解析 `InstanceData`；失败保留旧值 |
| `Event { key, event, args }` | path_key + 事件名 + 参数 | 只处理 `event == "message"`，取 `args[0]` |
| `InvokeError { tag, message }` | 调用 tag + 原因 | 只处理 `tag == "send"` |

pump 逻辑（`InstanceView::pump`，33ms）：

1. 排空 `ClientEvent`；
2. 排空 `GlobalHotKeyEvent`（只处理 Pressed）；
3. 执行待定贴底重试；
4. 执行窗口属性重试（hittest）。

## 7. 扩展指南

### 新增一个事件处理

1. 确认服务端事件名与参数形状。
2. 在 `InstanceView::handle_client_event` 的 `ClientEvent::Event` 分支增加匹配（当前只匹配 `"message"`）。
3. 若事件属于其它 path，需要先在 UI 侧保存/比较更多 path_key；当前只保存一个 `self.path_key`。
4. 更新 [instance-protocol.md](../reference/instance-protocol.md) 与 [instance-window.md](instance-window.md)。

### 新增一个 invoke 并拿到返回值

当前成功结果被丢弃。最小改法：

- 给 `Command::Invoke` 增加一个 `tokio::sync::oneshot::Sender<Result<Value, String>>`；
- `pending` 保存 `Option<oneshot::Sender<...>>`（以及 tag）；
- `handle_server_message` 在 Result 成功时发送 `data`；
- UI 侧用 `runtime.spawn` + 再投递一个 `ClientEvent` 回到 pump，或提供回调。

如果只是“发出去、失败提示”，继续用现有 tag 机制即可。

### 新增一个订阅 path

`ClientHandle::attach` 已经支持任意 path；但 UI 只保存一个 `path_key`。若要同时订阅多个 path，需要在 `InstanceView` 中维护多个 key/模型，或者恢复设计稿中的 `Bus` 层。

### 让自动重连可关闭

需要把 `auto_reconnect` 传进 `client::spawn`/任务；当前函数签名只有 url 与事件通道。注意关闭后 UI 会永久停在断开状态。

## 8. 与 frontend `client.ts` 的对照

| 行为 | frontend | Rust client |
| --- | --- | --- |
| path key | `JSON.stringify(path)` | `path.join(",")` |
| 订阅共享 | `ClientBus` + 引用计数 + 0ms 延迟销毁 | `attached` 集合，无引用计数 |
| 连接未建立时 invoke | 在 CONNECTING 阶段排队 | 立即失败 |
| 重连后 attach | 按 busMap 重放 | 按 `attached` 重放 |
| 消息 data | 每个 Bus 保存 | 任务不保存，UI 保存最近一次 `InstanceData` |
| 事件监听 | Bus 分发 | UI 单点匹配 event 名 |
| 服务端 call | 查 handler 并回包 | 一律 `No handler` |
| 自动重连 | 有开关 | 总是重连 |
| 结果数据 | Promise resolve | 成功 data 丢弃 |

这些差异是当前“单窗口最小实现”的取舍；扩展多窗口/模块前应先补齐 Bus 与 RPC 返回。
