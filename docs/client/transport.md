# WebSocket、协议与事件桥

本文说明 `client/` 中网络层如何工作：订阅、调用、重连、心跳、错误如何到达 UI。协议字段的完整定义见 [instance-protocol.md](../reference/instance-protocol.md)。

实现位置：

- `src/client/connection.rs`：tokio 任务、WS、重连、心跳、`ClientHandle`、`ClientBus`
- `src/client/protocol.rs`：`ClientMessage`、`ServerMessage`、`InstanceData` 等
- `src/windows/instance/mod.rs` + `events.rs`：消费 `InstanceEvent` 的 UI 控制器（结构体在 `mod.rs`，drain/处理在 `events.rs`）
- `src/main.rs`：创建 runtime 与 client 任务

## 1. 线程与通道

```text
UI 线程                                      tokio 线程
────────                                     ──────────
ClientHandle::attach / ClientBus::detach/invoke
   │ UnboundedSender<Command>
   └──────────────────────────────────────▶  client::connection::run
                                                │
                                                │  std::sync::mpsc::Sender<InstanceEvent>
   ┌────────────────────────────────────────────┘
   ▼  std::sync::mpsc::Receiver<InstanceEvent>
33ms Slint Timer 轮询 → events.rs::handle_instance_event
```

- **命令通道**：tokio `unbounded_channel<Command>`；UI 线程不阻塞。
- **事件通道**：`std::sync::mpsc::channel<InstanceEvent>`；网络任务使用 `send` 不会阻塞，接收端由 UI Timer 轮询。
- 网络事件没有使用 `slint::invoke_from_event_loop`；这是与设计稿的差异。33ms 的延迟对聊天消息足够，且实现简单。全局热键是例外：它从 `global-hotkey` 的 X11 线程经 `upgrade_in_event_loop` 回 UI 线程，见 [x11-and-placement.md §8](x11-and-placement.md#8-全局快捷键)。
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

实现：每个 path 一个 `BusState`（data 缓存、事件/数据监听器、本地 handler），由 `ClientBus` 持有并做本地引用计数；网络任务另外维护 `attached: Vec<Vec<String>>` 用于重连重放。

- `ClientHandle::attach(path)` → 返回 `ClientBus`，引用计数 +1；首次 attach 才发送 `Command::Attach`（已连接时立即发 `attach`，未连接时由 onopen 重放）。
- `ClientBus::detach()` 或 Drop → 引用计数 -1；归零后延迟 0ms 再清理 BusState 并发送 `Command::Detach`，用来合并同一帧内的 detach → attach。
- 每次 WebSocket 连接成功（首次或重连）后，会把当前 `attached` 全部重发一遍；服务端 attach 是幂等的。
- 断线期间的 attach/detach 只更新本地状态；重连时自然重放。
- UI 侧按 Bus 的 `path_key` 路由事件；`path_key = path.join(",")`，只在本地使用。

与 frontend 的差异：

- path key 用 `path.join(",")`，frontend 用 `JSON.stringify(path)`。
- 订阅语义（`ClientBus`、引用计数、0ms 延迟 teardown）已与 frontend 一致。

### path_key 的边界

`path.join(",")` 简单，但路径元素如果本身含逗号，可能和另一条路径冲突（例如 `["a,b"]` 和 `["a","b"]`）。当前 Instance path 固定为 `["inst", name]`，name 通常不含逗号；新增 path 时注意这个限制，或改用 `serde_json::to_string(path)` 作 key（frontend 使用 `JSON.stringify`）。

## 4. RPC（invoke / result / call）

### 客户端发起 invoke

```rust
bus.invoke("message", vec![Value::String(text)])   // 返回 InvokeFuture
bus.invoke_tagged("message", args, "send")          // 失败时额外触发 on_invoke_error
```

- `ClientBus::invoke` 生成 `id`（进程号 + 原子自增），先在 `pending` 里登记 oneshot 响应通道，再发送 `{"type":"invoke",...}`。
- `pending: HashMap<id, PendingCall>` 同时保存 tag 与响应通道；tag 只用于把失败路由到 `on_invoke_error`。
- 服务端返回 `result`：
  - 成功 → `Ok(data)` 交给 `InvokeFuture`；
  - 失败 → `Err(message)` 交给 `InvokeFuture`，带 tag 时同时触发 `on_invoke_error`；
  - 未知 id（没有 pending）忽略。
- `events.rs::on_send` 用 `runtime.spawn` await `InvokeFuture`，失败时投递 `InstanceEvent::SendError`。

### 失败路径

- 离线阶段收到 invoke：在任务循环顶部排空命令时立即以 `"WebSocket is not connected"` reject 对应的 `InvokeFuture`（带 tag 的同时触发 `on_invoke_error`），不排队。更精确地说：任务刚启动、或者连接失败后的退避等待期间到达的 invoke 会走这条路径；如果 invoke 恰好落在 `connect_async` 拨号过程中，它会留在命令通道里，等连接成功后按正常 invoke 发送。
- 发送过程中 socket 出错/断开：跳出连接循环；此时 `pending` 中的所有调用都会以断开原因 reject（如 `"发送 invoke 失败"`、`"WebSocket 错误：..."`、`"心跳超时"`）。
- UI 收到错误后：如果输入框为空，恢复 `last_sent`；显示 3 秒错误行。若用户已经输入了新内容，则不覆盖。

### 服务端发起 call

`ServerMessage::Call` 通过 `ClientBus::func` / `func_async` 注册的 handler 处理：

- 找不到 BusState → `{"type":"result","id":"<原 id>","isError":true,"error":"No bus found for path ..."}`；
- 找不到方法 → `{"type":"result","id":"<原 id>","isError":true,"error":"No handler for method ..."}`；
- handler 成功/失败分别回 `result.data` / `result.error`；panic 被捕获后回复错误，不断开连接。

## 5. 连接生命周期、心跳与重连

### 连接建立

1. 任务循环先排空离线命令（attach/detach 更新本地 Bus 状态，invoke 立即以 `"WebSocket is not connected"` 失败）。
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
  - 遍历 `pending`，以断开原因 reject 所有 `InvokeFuture`（带 tag 的同时触发 `on_invoke_error`）；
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

`InstanceEvent` 定义在 `windows/instance/mod.rs`，由网络回调（tokio 线程）通过 `std::sync::mpsc` 投递给 UI：

| 事件 | 负载 | UI 处理 |
| --- | --- | --- |
| `Connected` | — | 打印“已连接实例服务” |
| `Disconnected(String)` | 原因 | 打印“实例服务断开：...” |
| `Data(InstanceData)` | 解析后的数据 | 更新 running 与状态栏；解析失败保留旧值 |
| `Message(InstanceMessage)` | 一条消息 | 追加到 `VecModel<ConversationLine>`（同时写入到期 `deadline`） |
| `SendError(String)` | invoke 失败原因 | 草稿为空时恢复 `last_sent`，显示 3 秒错误 |

pump 逻辑（`events.rs::pump`，33ms）：

1. 排空 `InstanceEvent`；
2. 调用 `expiry::expire_lines()`：到期的消息先淡出、动画后删行；
3. 执行待定贴底重试；
4. 执行窗口属性重试（hittest）。

全局热键不再经过 pump：X11 走 `set_event_handler`，KDE Wayland 走 KGlobalAccel；两者都经 Slint 事件循环投递到 UI 线程，见 [x11-and-placement.md §8](x11-and-placement.md#8-全局快捷键)。

## 7. 扩展指南

### 新增一个事件处理

1. 确认服务端事件名与参数形状。
2. 在 `lifecycle.rs::new` 里用 `bus.on("事件名", ...)` 注册监听，解析参数后投递新的 `InstanceEvent`，再在 `events.rs::handle_instance_event` 里处理。
3. 若事件属于其它 path，需要为该 path 再 attach 一个 Bus；当前 `InstanceView` 只 attach 一个 path。
4. 更新 [instance-protocol.md](../reference/instance-protocol.md) 与 [instance-window.md](instance-window.md)。

### 新增一个 invoke 方法

用 `bus.invoke("memory.get", args)`，在 tokio runtime 上 await `InvokeFuture`：成功得到 `Value`，失败得到 `Err(String)`。需要 UI 提示时，把结果包成 `InstanceEvent` 投递回 UI 线程；只关心失败提示时可用 `invoke_tagged` + `on_invoke_error`。

### 新增一个订阅 path

`ClientHandle::attach` 已经支持任意 path 并返回 `ClientBus`；但 `InstanceView` 目前只 attach 一个 path。若要同时订阅多个 path，需要新增 controller 或在 `InstanceView` 中保存多个 Bus。

### 让自动重连可关闭

需要把 `auto_reconnect` 传进 `client::spawn`/任务；当前函数签名只有 url 与事件通道。注意关闭后 UI 会永久停在断开状态。

## 8. 与 frontend `client.ts` 的对照

| 行为 | frontend | Rust client |
| --- | --- | --- |
| path key | `JSON.stringify(path)` | `path.join(",")` |
| 订阅共享 | `ClientBus` + 引用计数 + 0ms 延迟销毁 | `ClientBus` + 引用计数 + 0ms 延迟销毁 |
| 连接未建立时 invoke | 在 CONNECTING 阶段排队 | 拨号中等待，退避期间立即失败 |
| 重连后 attach | 按 busMap 重放 | 按 `attached` 重放 |
| 消息 data | 每个 Bus 保存 | 每个 BusState 保存 |
| 事件监听 | Bus 分发 | Bus 分发 |
| 服务端 call | 查 handler 并回包 | 查 Bus handler 并回包 |
| 自动重连 | 有开关 | 总是重连 |
| 结果数据 | Promise resolve | `InvokeFuture` resolve |

除 path key 与自动重连外，订阅与 RPC 语义已和 frontend 对齐。
