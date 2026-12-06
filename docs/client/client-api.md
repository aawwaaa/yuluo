# ClientHandle API

本文是 `client/src/client/connection.rs` 里 `ClientHandle` 的使用手册。它对应 frontend 的 `Client` / `ClientBus`，但把 Bus 的职责收进了同一个句柄：所有操作都带 `path`，所有监听器都通过 `Subscription` 管理生命周期。

相关文档：

- 线程模型与完整数据流：[overview.md](overview.md)
- WebSocket 生命周期、重连、RPC 细节：[transport.md](transport.md)
- 协议字段：[instance-protocol.md](../reference/instance-protocol.md)

## 1. 创建与关闭

```rust
let client = client::spawn(runtime.handle(), config.connection.url.clone());
// ...
client.close();
```

- `spawn` 需要 tokio runtime handle；会在该 runtime 上启动唯一的 WebSocket 任务。
- `ClientHandle` 是 `Clone` 的，可以分发给多个窗口/控制器。
- `close()` 会：
  - 拒绝所有未完成的 invoke；
  - 清理本地 Bus、监听器、缓存和 handler；
  - 停止自动重连；
  - 向网络任务发送 `Command::Close`。
- 不调用 `close()` 时，最后一个 `ClientHandle` 被 Drop 后命令通道关闭，网络任务也会退出。

## 2. 订阅 path

```rust
client.attach(path.clone());   // 引用计数 +1
client.detach(path.clone());   // 引用计数 -1
```

- 同一 path 可以被多个窗口/组件同时使用。
- 只有引用计数从 `1 -> 0` 时才安排真正的 teardown；teardown 延迟一个 tokio 任务执行，用来合并“同一帧内 detach 后又 attach”的情况。
- 首次 attach 会发送 `{"type":"attach"}`；引用计数归零并 teardown 后发送 `{"type":"detach"}`。
- 重连成功后，网络任务会重放当前所有已订阅 path 的 attach。
- 断线期间的 attach/detach 只更新本地状态，重连时自然重放。

`path_key` 仍是 `path.join(",")`。它只用于本地路由，不上线；路径元素不要包含逗号。

## 3. 监听数据

```rust
let _data = client.on_data(path.clone(), move |data| {
    // data: &serde_json::Value
});
```

- 每个 path 缓存最近一次收到 `data`。
- 注册监听器时，如果已经有缓存，会立即回调一次。
- 回调运行在 tokio 线程，不能直接碰 Slint / UI。
- 返回的 `Subscription` 必须一直持有；Drop 时自动取消监听。
- `data` 是整体替换，不做字段合并。

同步读取缓存：

```rust
if let Some(data) = client.data(&path) {
    // ...
}
```

## 4. 监听事件

```rust
let _message = client.on(path.clone(), "message", move |args| {
    // args: Vec<serde_json::Value>
});
```

- 事件名对应服务端 `event` 消息的 `event` 字段。
- 同一个事件可以注册多个监听器。
- 回调在 tokio 线程执行；一个监听器 panic 不会影响其他监听器。
- 同样通过 `Subscription` 管理生命周期。

## 5. 连接状态与调用错误

```rust
let _connected = client.on_connected(|| { /* ... */ });

let _disconnected = client.on_disconnected(|reason| {
    // reason: &str
});

let _invoke_error = client.on_invoke_error(|tag, message| {
    // tag 对应 invoke(..., Some(tag))
});
```

- `on_connected` 每次 WebSocket 建立成功都会触发。
- `on_disconnected` 在连接失败、断开、心跳超时、服务端关闭时触发；主动 `close()` 不触发。
- `on_invoke_error` 只针对带 tag 的 invoke，且只在失败时触发；成功结果请用 `InvokeFuture`。

## 6. 调用远程方法

```rust
let value = client
    .invoke_value(path.clone(), "message", vec![serde_json::json!("hello")])
    .await?;
```

完整签名：

```rust
pub fn invoke(
    &self,
    path: Vec<String>,
    name: &str,
    args: Vec<Value>,
    tag: Option<&str>,
) -> InvokeFuture;

pub fn invoke_value(
    &self,
    path: Vec<String>,
    name: &str,
    args: Vec<Value>,
) -> InvokeFuture;
```

`InvokeFuture` 实现 `Future<Output = Result<Value, String>>`：

- 成功：`Ok(data)`，`data` 为服务端 `result` 的 `data`；没有 data 时为 `Value::Null`。
- 失败：`Err(message)`，来自服务端 `error` 或连接/关闭原因。
- 调用会先在共享 `pending` 表里登记，再发送命令，避免响应早于登记。
- 连接断开或 `close()` 时，所有 pending 调用都会被 reject。
- 断线期间（任务处于退避等待）到达的 invoke 会立即以 `"WebSocket is not connected"` 失败。
- 如果 invoke 恰好落在首次连接/重连的拨号过程中，会等连接建立后再发送。
- 带 `tag` 时，失败还会额外触发 `on_invoke_error(tag, message)`；成功不会触发。只关心失败提示、不关心返回值的调用方可以继续用 tag 模式并忽略返回的 Future。

## 7. 注册客户端函数

服务端可以通过 `call` 消息调用本地函数。

同步：

```rust
client.func(path.clone(), "ping", |_args| Ok(serde_json::json!("pong")));
```

异步：

```rust
client.func_async(path.clone(), "fetch", |args| async move {
    // 可以做 I/O；不要阻塞 tokio worker
    Ok(serde_json::json!({ "ok": true, "args": args }))
});
```

行为：

- handler 的返回值会作为 `result.data`；返回 `Err(message)` 会作为 `result.error`。
- handler 在 tokio 任务中执行；同步 handler 必须快速返回，耗时操作请用 `func_async` 或 `spawn_blocking`。
- handler panic 会被捕获，并向服务端回复错误，不会断开连接。
- 没有对应 Bus 时回复 `No bus found for path ...`；没有对应方法时回复 `No handler for method "..."`。
- 同一个 path/name 重复注册会覆盖旧 handler。

## 8. Subscription 生命周期

`on`、`on_data`、`on_connected`、`on_disconnected`、`on_invoke_error` 都返回 `Subscription`：

```rust
struct View {
    _data: Subscription,
    _message: Subscription,
}
```

- `Subscription` 是 `#[must_use]`；如果直接丢弃，监听会立刻取消。
- 建议把它存进控制器结构体，和窗口生命周期绑定。
- Bus 被 detach/teardown 时，挂在该 path 上的监听器也会被清理。

## 9. 线程模型

```text
UI 线程                                    tokio 线程
────────                                   ──────────
ClientHandle::attach/detach/invoke ──────▶ Command
ClientHandle::on/on_data/func ───────────▶ Shared 注册表
                                           │
                                           ├─ 回调 on_data / on
                                           ├─ 连接回调 on_connected / on_disconnected
                                           └─ 服务端 call → func handler
UI 线程 ◀──── InstanceEvent (std mpsc) ◀── 回调里 send()
```

约束：

- 监听器类型是 `Fn(...) + Send + Sync + 'static`，因为它们在 tokio 线程被调用。
- **不要在监听器里直接操作 Slint 组件**。正确做法是向 UI 线程的 `std::sync::mpsc` 发消息，由 Slint `Timer` 拉取（当前 `InstanceView` 的 33ms pump 就是这样做的）。
- `InstanceView` 的 `InstanceEvent` 就是这层桥：`Data(InstanceData)`、`Message(InstanceMessage)`、`Connected`、`Disconnected`、`SendError`。
- invoke 的 Future 也应在 tokio runtime 上 await；`InstanceView::on_send` 通过 `runtime.spawn` 等待结果后再把 `SendError` 投递给 UI 线程。

## 10. 与 frontend `client.ts` 的对应

| frontend | Rust |
| --- | --- |
| `new Client(url)` | `spawn(runtime.handle(), url)` |
| `client.attach(path)` | `ClientHandle::attach(path)`（带引用计数） |
| `bus.detach()` | `ClientHandle::detach(path)` |
| `bus.on(event, cb)` | `ClientHandle::on(path, event, cb)` |
| `bus.onData(cb)` | `ClientHandle::on_data(path, cb)` |
| `bus.data` | `ClientHandle::data(&path)` |
| `bus.invoke(method, ...args)` | `invoke` / `invoke_value` → `InvokeFuture` |
| `bus.func(method, handler)` | `func` / `func_async` |
| `client.close()` | `ClientHandle::close()` |
| Promise reject | `InvokeFuture` 的 `Err(String)` |
| 连接事件（无直接 Bus API） | `on_connected` / `on_disconnected` |
| 失败 tag（frontend 内部） | `on_invoke_error(tag, message)` |

当前 Rust 侧没有单独暴露 `ClientBus` 类型；一个 path 的状态由 `ClientHandle` + `Shared` 内部管理，外部只需要持有 `ClientHandle` 和 `Subscription`。
