// 该模块是通用的 WebSocket / RPC 传输层：当前 Instance 窗口只用到其中一部分，
// 事件监听、数据监听和服务端回调等 API 为后续多窗口/模块保留。
#![allow(dead_code)]

use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use super::protocol::{ClientMessage, ServerMessage, path_key};

/// 事件监听器：参数来自服务端 event 消息的 `args`。
type EventCallback = Arc<dyn Fn(Vec<Value>) + Send + Sync + 'static>;

/// 数据监听器：参数是服务端 data 消息的整体数据。
type DataCallback = Arc<dyn Fn(&Value) + Send + Sync + 'static>;

type ConnectedCallback = Arc<dyn Fn() + Send + Sync + 'static>;
type DisconnectedCallback = Arc<dyn Fn(&str) + Send + Sync + 'static>;
type InvokeErrorCallback = Arc<dyn Fn(&str, &str) + Send + Sync + 'static>;

/// 客户端本地函数返回的 Future。
pub type ClientFuncFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'static>>;

/// 客户端本地函数。服务端通过 `call` 消息调用。
pub type ClientFunc = Arc<dyn Fn(Vec<Value>) -> ClientFuncFuture + Send + Sync + 'static>;

struct ListenerEntry<T> {
    id: u64,
    callback: T,
}

/// 一个 path 在本地的状态，对应 frontend `client.ts` 里的 `ClientBus`。
struct BusState {
    path: Vec<String>,
    /// 本地引用计数。只有最后一个使用者释放后才真正 detach。
    refs: usize,
    /// 是否已经向服务端发送过 attach（或由重连逻辑重放）。
    attached: bool,
    /// 延迟销毁的代数，用于取消旧的一次销毁任务。
    teardown_generation: u64,
    data: Option<Value>,
    events: HashMap<String, Vec<ListenerEntry<EventCallback>>>,
    data_listeners: Vec<ListenerEntry<DataCallback>>,
    handlers: HashMap<String, ClientFunc>,
}

impl BusState {
    fn new(path: Vec<String>) -> Self {
        Self {
            path,
            refs: 0,
            attached: false,
            teardown_generation: 0,
            data: None,
            events: HashMap::new(),
            data_listeners: Vec::new(),
            handlers: HashMap::new(),
        }
    }
}

/// `ClientHandle` 与网络任务共享的状态。
struct Shared {
    buses: HashMap<String, BusState>,
    /// 已发出但还没有收到 result 的调用。放在共享状态里，
    /// 这样 `close` 可以立即拒绝它们，而不必等网络任务醒来。
    pending: HashMap<String, PendingCall>,
    connected_listeners: Vec<ListenerEntry<ConnectedCallback>>,
    disconnected_listeners: Vec<ListenerEntry<DisconnectedCallback>>,
    invoke_error_listeners: Vec<ListenerEntry<InvokeErrorCallback>>,
    next_listener_id: u64,
    closed: bool,
}

impl Shared {
    fn new() -> Self {
        Self {
            buses: HashMap::new(),
            pending: HashMap::new(),
            connected_listeners: Vec::new(),
            disconnected_listeners: Vec::new(),
            invoke_error_listeners: Vec::new(),
            next_listener_id: 0,
            closed: false,
        }
    }

    fn next_listener_id(&mut self) -> u64 {
        let id = self.next_listener_id;
        self.next_listener_id = self.next_listener_id.wrapping_add(1);
        id
    }
}

fn lock_shared(shared: &Arc<Mutex<Shared>>) -> MutexGuard<'_, Shared> {
    shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

enum Command {
    Attach(Vec<String>),
    Detach(Vec<String>),
    Invoke {
        id: String,
        path: Vec<String>,
        name: String,
        args: Vec<Value>,
    },
    Close,
}

struct PendingCall {
    tag: Option<String>,
    responder: Option<oneshot::Sender<Result<Value, String>>>,
}

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = futures_util::stream::SplitSink<Ws, Message>;

#[derive(Clone)]
pub struct ClientHandle {
    tx: UnboundedSender<Command>,
    shared: Arc<Mutex<Shared>>,
    runtime: tokio::runtime::Handle,
}

/// `on` / `on_data` 返回的订阅句柄。Drop 时自动取消监听。
#[must_use = "丢弃 Subscription 会立即取消监听"]
pub struct Subscription {
    shared: Arc<Mutex<Shared>>,
    key: String,
    id: u64,
    kind: SubscriptionKind,
}

enum SubscriptionKind {
    Event(String),
    Data,
    Connected,
    Disconnected,
    InvokeError,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let mut shared = lock_shared(&self.shared);

        match &self.kind {
            SubscriptionKind::Event(event) => {
                let Some(bus) = shared.buses.get_mut(&self.key) else {
                    return;
                };
                let empty = if let Some(listeners) = bus.events.get_mut(event) {
                    listeners.retain(|entry| entry.id != self.id);
                    listeners.is_empty()
                } else {
                    false
                };
                if empty {
                    bus.events.remove(event);
                }
            }
            SubscriptionKind::Data => {
                if let Some(bus) = shared.buses.get_mut(&self.key) {
                    bus.data_listeners.retain(|entry| entry.id != self.id);
                }
            }
            SubscriptionKind::Connected => {
                shared
                    .connected_listeners
                    .retain(|entry| entry.id != self.id);
            }
            SubscriptionKind::Disconnected => {
                shared
                    .disconnected_listeners
                    .retain(|entry| entry.id != self.id);
            }
            SubscriptionKind::InvokeError => {
                shared
                    .invoke_error_listeners
                    .retain(|entry| entry.id != self.id);
            }
        }
    }
}

/// `ClientHandle::invoke` 的返回值。
///
/// 直接 `.await` 即可拿到服务端方法的结果；也可以忽略它，
/// 此时只通过 `on_invoke_error` 监听带 tag 的失败。
pub struct InvokeFuture {
    rx: oneshot::Receiver<Result<Value, String>>,
}

impl Future for InvokeFuture {
    type Output = Result<Value, String>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        // `oneshot::Receiver` 是 Unpin 的，因此这里不需要 pin projection。
        let this = self.get_mut();
        match Pin::new(&mut this.rx).poll(cx) {
            Poll::Ready(Ok(result)) => Poll::Ready(result),
            Poll::Ready(Err(_)) => Poll::Ready(Err("调用已取消".to_string())),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// 一个 path 的本地句柄，对应 frontend `client.ts` 里的 `ClientBus`。
///
/// 通过 [`ClientHandle::attach`] 获取，持有期间 path 保持订阅；数据、事件、
/// invoke 和本地函数都挂在 Bus 上，不再需要反复传 path。
///
/// Bus 内部持有一个引用计数。Drop 或 [`ClientBus::detach`] 释放这一次引用，
/// 只有同一 path 的最后一个 Bus 释放后，才会清理本地状态并发送 detach。
pub struct ClientBus {
    client: ClientHandle,
    path: Vec<String>,
    released: bool,
}

impl ClientBus {
    fn new(client: ClientHandle, path: Vec<String>) -> Self {
        Self {
            client,
            path,
            released: false,
        }
    }

    /// 该 Bus 订阅的 path。
    pub fn path(&self) -> &[String] {
        &self.path
    }

    /// 读取最近一次缓存的 data。
    pub fn data(&self) -> Option<Value> {
        self.client.data(&self.path)
    }

    /// 监听服务端推送的事件。返回的 `Subscription` 需要一直持有。
    pub fn on<F>(&self, event: &str, callback: F) -> Subscription
    where
        F: Fn(Vec<Value>) + Send + Sync + 'static,
    {
        self.client.on(self.path.clone(), event, callback)
    }

    /// 监听服务端推送的数据更新；已有缓存时会立即回调一次。
    pub fn on_data<F>(&self, callback: F) -> Subscription
    where
        F: Fn(&Value) + Send + Sync + 'static,
    {
        self.client.on_data(self.path.clone(), callback)
    }

    /// 调用远程方法（客户端调用服务端）。
    pub fn invoke(&self, name: &str, args: Vec<Value>) -> InvokeFuture {
        self.client.invoke(self.path.clone(), name, args, None)
    }

    /// 与 [`ClientBus::invoke`] 相同，但失败时额外触发 `on_invoke_error(tag, ...)`。
    pub fn invoke_tagged(&self, name: &str, args: Vec<Value>, tag: &str) -> InvokeFuture {
        self.client.invoke(self.path.clone(), name, args, Some(tag))
    }

    /// 注册一个同步的客户端本地函数，供服务端通过 `call` 调用。
    pub fn func<F>(&self, name: &str, handler: F)
    where
        F: Fn(Vec<Value>) -> Result<Value, String> + Send + Sync + 'static,
    {
        self.client.func(self.path.clone(), name, handler);
    }

    /// 注册一个异步的客户端本地函数，供服务端通过 `call` 调用。
    pub fn func_async<F, Fut>(&self, name: &str, handler: F)
    where
        F: Fn(Vec<Value>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, String>> + Send + 'static,
    {
        self.client.func_async(self.path.clone(), name, handler);
    }

    /// 释放这一次引用。与直接 Drop 等价，但语义更明确。
    pub fn detach(mut self) {
        self.released = true;
        self.client.detach(self.path.clone());
    }
}

impl Drop for ClientBus {
    fn drop(&mut self) {
        if !self.released {
            self.client.detach(self.path.clone());
        }
    }
}

impl ClientHandle {
    /// 获取一个 path 的 [`ClientBus`]，并增加一次本地引用。
    ///
    /// 同一个 path 可以被多处同时使用，各自拿到一个 Bus；只有全部释放后
    /// 才清理本地状态并发送 detach。调用方持有返回的 Bus 即可，
    /// 不需要再单独保存 path 或手动 attach。
    pub fn attach(&self, path: Vec<String>) -> ClientBus {
        let key = path_key(&path);
        let mut should_attach = false;

        {
            let mut shared = lock_shared(&self.shared);
            if !shared.closed {
                let bus = shared
                    .buses
                    .entry(key.clone())
                    .or_insert_with(|| BusState::new(path.clone()));
                bus.refs += 1;

                if !bus.attached {
                    bus.attached = true;
                    should_attach = true;
                }
            }
        }

        if should_attach && self.tx.send(Command::Attach(path.clone())).is_err() {
            // 网络任务已经退出。撤销 attached 标记，下次 attach 还能重试。
            if let Some(bus) = lock_shared(&self.shared).buses.get_mut(&key) {
                bus.attached = false;
            }
        }

        // 客户端已关闭时也返回 Bus，但不会真的订阅；释放时 detach 也是无操作。
        ClientBus::new(self.clone(), path)
    }

    /// 释放一次对 path 的引用（由 [`ClientBus`] 的 Drop 调用）。
    ///
    /// 引用计数归零后延迟一个任务再清理，给“同一帧内 detach 又 attach”
    /// 留出合并机会，和 frontend 的 0ms teardown 行为一致。
    fn detach(&self, path: Vec<String>) {
        let key = path_key(&path);

        let pending = {
            let mut shared = lock_shared(&self.shared);
            let Some(bus) = shared.buses.get_mut(&key) else {
                return;
            };
            if bus.refs == 0 {
                return;
            }

            bus.refs -= 1;
            if bus.refs > 0 {
                return;
            }

            bus.teardown_generation = bus.teardown_generation.wrapping_add(1);
            (bus.path.clone(), bus.teardown_generation)
        };

        let (path, generation) = pending;
        let shared = self.shared.clone();
        let tx = self.tx.clone();
        self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(0)).await;

            let mut shared = lock_shared(&shared);
            let should_detach = shared
                .buses
                .get(&key)
                .map(|bus| bus.refs == 0 && bus.teardown_generation == generation)
                .unwrap_or(false);

            if should_detach {
                shared.buses.remove(&key);
                // 在持有锁时发送，保证和紧接着的 attach 保持“先 detach 后 attach”的顺序。
                let _ = tx.send(Command::Detach(path));
            }
        });
    }

    /// 调用远程方法（客户端调用服务端），返回其结果。
    ///
    /// `tag` 保留原有语义：失败时额外触发 `on_invoke_error` 监听器。
    /// 不需要返回值、只关心失败提示的调用方可以忽略返回的 Future。
    fn invoke(
        &self,
        path: Vec<String>,
        name: &str,
        args: Vec<Value>,
        tag: Option<&str>,
    ) -> InvokeFuture {
        let (responder, rx) = oneshot::channel();
        let id = next_id();

        {
            let mut shared = lock_shared(&self.shared);
            if shared.closed {
                drop(shared);
                let message = "Client closed".to_string();
                if let Some(tag) = tag {
                    emit_invoke_error(&self.shared, tag, &message);
                }
                let _ = responder.send(Err(message));
                return InvokeFuture { rx };
            }

            // 先登记再发送，避免服务端响应早于登记。
            shared.pending.insert(
                id.clone(),
                PendingCall {
                    tag: tag.map(str::to_string),
                    responder: Some(responder),
                },
            );
        }

        let command = Command::Invoke {
            id: id.clone(),
            path,
            name: name.to_string(),
            args,
        };

        if self.tx.send(command).is_err() {
            let call = lock_shared(&self.shared).pending.remove(&id);
            if let Some(call) = call {
                reject_invoke(
                    &self.shared,
                    call.tag,
                    call.responder,
                    "WebSocket is not connected",
                );
            }
        }

        InvokeFuture { rx }
    }

    /// 监听服务端推送的事件。
    ///
    /// 返回的 `Subscription` 需要一直持有；Drop 时自动取消。
    fn on<F>(&self, path: Vec<String>, event: &str, callback: F) -> Subscription
    where
        F: Fn(Vec<Value>) + Send + Sync + 'static,
    {
        let key = path_key(&path);
        let callback: EventCallback = Arc::new(callback);

        let mut shared = lock_shared(&self.shared);
        let id = shared.next_listener_id();
        let bus = shared
            .buses
            .entry(key.clone())
            .or_insert_with(|| BusState::new(path));
        bus.events
            .entry(event.to_string())
            .or_default()
            .push(ListenerEntry { id, callback });
        drop(shared);

        Subscription {
            shared: self.shared.clone(),
            key,
            id,
            kind: SubscriptionKind::Event(event.to_string()),
        }
    }

    /// 监听服务端推送的数据更新。
    ///
    /// 如果当前已经缓存了数据，会立即回调一次。
    fn on_data<F>(&self, path: Vec<String>, callback: F) -> Subscription
    where
        F: Fn(&Value) + Send + Sync + 'static,
    {
        let key = path_key(&path);
        let callback: DataCallback = Arc::new(callback);

        let cached = {
            let mut shared = lock_shared(&self.shared);
            let id = shared.next_listener_id();
            let bus = shared
                .buses
                .entry(key.clone())
                .or_insert_with(|| BusState::new(path));
            bus.data_listeners.push(ListenerEntry {
                id,
                callback: callback.clone(),
            });
            (id, bus.data.clone())
        };

        let (id, cached) = cached;
        if let Some(data) = cached
            && std::panic::catch_unwind(AssertUnwindSafe(|| callback(&data))).is_err()
        {
            eprintln!("数据监听器执行失败：{key}");
        }

        Subscription {
            shared: self.shared.clone(),
            key,
            id,
            kind: SubscriptionKind::Data,
        }
    }

    /// 监听 WebSocket 连接建立。
    pub fn on_connected<F>(&self, callback: F) -> Subscription
    where
        F: Fn() + Send + Sync + 'static,
    {
        let callback: ConnectedCallback = Arc::new(callback);
        let key = String::new();

        let mut shared = lock_shared(&self.shared);
        let id = shared.next_listener_id();
        shared
            .connected_listeners
            .push(ListenerEntry { id, callback });
        drop(shared);

        Subscription {
            shared: self.shared.clone(),
            key,
            id,
            kind: SubscriptionKind::Connected,
        }
    }

    /// 监听 WebSocket 断开，参数是断开原因。
    pub fn on_disconnected<F>(&self, callback: F) -> Subscription
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        let callback: DisconnectedCallback = Arc::new(callback);
        let key = String::new();

        let mut shared = lock_shared(&self.shared);
        let id = shared.next_listener_id();
        shared
            .disconnected_listeners
            .push(ListenerEntry { id, callback });
        drop(shared);

        Subscription {
            shared: self.shared.clone(),
            key,
            id,
            kind: SubscriptionKind::Disconnected,
        }
    }

    /// 监听带 tag 的 invoke 失败。回调参数是 `(tag, message)`。
    pub fn on_invoke_error<F>(&self, callback: F) -> Subscription
    where
        F: Fn(&str, &str) + Send + Sync + 'static,
    {
        let callback: InvokeErrorCallback = Arc::new(callback);
        let key = String::new();

        let mut shared = lock_shared(&self.shared);
        let id = shared.next_listener_id();
        shared
            .invoke_error_listeners
            .push(ListenerEntry { id, callback });
        drop(shared);

        Subscription {
            shared: self.shared.clone(),
            key,
            id,
            kind: SubscriptionKind::InvokeError,
        }
    }

    /// 注册一个同步的客户端本地函数，供服务端通过 `call` 调用。
    fn func<F>(&self, path: Vec<String>, name: &str, handler: F)
    where
        F: Fn(Vec<Value>) -> Result<Value, String> + Send + Sync + 'static,
    {
        let handler: ClientFunc = Arc::new(move |args| {
            let result = handler(args);
            Box::pin(async move { result })
        });
        self.set_handler(path, name, handler);
    }

    /// 注册一个异步的客户端本地函数，供服务端通过 `call` 调用。
    fn func_async<F, Fut>(&self, path: Vec<String>, name: &str, handler: F)
    where
        F: Fn(Vec<Value>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, String>> + Send + 'static,
    {
        let handler: ClientFunc = Arc::new(move |args| {
            let future: ClientFuncFuture = Box::pin(handler(args));
            future
        });
        self.set_handler(path, name, handler);
    }

    fn set_handler(&self, path: Vec<String>, name: &str, handler: ClientFunc) {
        let key = path_key(&path);
        let mut shared = lock_shared(&self.shared);
        let bus = shared
            .buses
            .entry(key)
            .or_insert_with(|| BusState::new(path));
        bus.handlers.insert(name.to_string(), handler);
    }

    /// 读取某个 path 最近一次缓存的数据。
    fn data(&self, path: &[String]) -> Option<Value> {
        lock_shared(&self.shared)
            .buses
            .get(&path_key(path))
            .and_then(|bus| bus.data.clone())
    }

    /// 主动关闭客户端：停止重连、拒绝未完成的调用并清理订阅。
    pub fn close(&self) {
        let mut shared = lock_shared(&self.shared);
        if shared.closed {
            return;
        }
        shared.closed = true;
        let calls = std::mem::take(&mut shared.pending);
        shared.buses.clear();
        drop(shared);

        for (_, call) in calls {
            reject_invoke(&self.shared, call.tag, call.responder, "Client closed");
        }

        let _ = self.tx.send(Command::Close);
    }
}

pub fn spawn(handle: &tokio::runtime::Handle, url: String) -> ClientHandle {
    let (tx, rx) = unbounded_channel();
    let shared = Arc::new(Mutex::new(Shared::new()));
    let task_shared = shared.clone();
    handle.spawn(run(url, rx, task_shared));
    ClientHandle {
        tx,
        shared,
        runtime: handle.clone(),
    }
}

fn next_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    format!(
        "{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

async fn send_json(sink: &mut WsSink, msg: &ClientMessage) -> Result<(), String> {
    let text = serde_json::to_string(msg).map_err(|err| err.to_string())?;
    sink.send(Message::Text(text.into()))
        .await
        .map_err(|err| err.to_string())
}

fn value_message(value: Value) -> String {
    match value {
        Value::String(text) => text,
        other => other.to_string(),
    }
}

fn emit_connected(shared: &Arc<Mutex<Shared>>) {
    let listeners = {
        let shared = lock_shared(shared);
        shared
            .connected_listeners
            .iter()
            .map(|entry| entry.callback.clone())
            .collect::<Vec<_>>()
    };
    for callback in listeners {
        if std::panic::catch_unwind(AssertUnwindSafe(|| callback())).is_err() {
            eprintln!("连接监听器执行失败");
        }
    }
}

fn emit_disconnected(shared: &Arc<Mutex<Shared>>, reason: &str) {
    let listeners = {
        let shared = lock_shared(shared);
        shared
            .disconnected_listeners
            .iter()
            .map(|entry| entry.callback.clone())
            .collect::<Vec<_>>()
    };
    for callback in listeners {
        if std::panic::catch_unwind(AssertUnwindSafe(|| callback(reason))).is_err() {
            eprintln!("断开监听器执行失败");
        }
    }
}

fn emit_invoke_error(shared: &Arc<Mutex<Shared>>, tag: &str, message: &str) {
    let listeners = {
        let shared = lock_shared(shared);
        shared
            .invoke_error_listeners
            .iter()
            .map(|entry| entry.callback.clone())
            .collect::<Vec<_>>()
    };
    for callback in listeners {
        if std::panic::catch_unwind(AssertUnwindSafe(|| callback(tag, message))).is_err() {
            eprintln!("调用错误监听器执行失败：{tag}");
        }
    }
}

fn reject_invoke(
    shared: &Arc<Mutex<Shared>>,
    tag: Option<String>,
    responder: Option<oneshot::Sender<Result<Value, String>>>,
    message: &str,
) {
    if let Some(tag) = tag {
        emit_invoke_error(shared, &tag, message);
    }
    if let Some(responder) = responder {
        let _ = responder.send(Err(message.to_string()));
    }
}

fn reject_pending_id(shared: &Arc<Mutex<Shared>>, id: &str, message: &str) {
    let call = lock_shared(shared).pending.remove(id);
    if let Some(call) = call {
        reject_invoke(shared, call.tag, call.responder, message);
    }
}

fn reject_all_pending(shared: &Arc<Mutex<Shared>>, message: &str) {
    let calls = {
        let mut shared = lock_shared(shared);
        std::mem::take(&mut shared.pending)
    };
    for (_, call) in calls {
        reject_invoke(shared, call.tag, call.responder, message);
    }
}

fn handle_server_message(
    msg: ServerMessage,
    shared: &Arc<Mutex<Shared>>,
    outbox: &UnboundedSender<ClientMessage>,
) -> Option<ClientMessage> {
    match msg {
        ServerMessage::Event { path, event, args } => {
            let key = path_key(&path);
            let listeners = {
                let shared = lock_shared(shared);
                shared
                    .buses
                    .get(&key)
                    .and_then(|bus| bus.events.get(&event))
                    .map(|listeners| {
                        listeners
                            .iter()
                            .map(|entry| entry.callback.clone())
                            .collect::<Vec<_>>()
                    })
            };

            if let Some(listeners) = listeners {
                for callback in listeners {
                    let result =
                        std::panic::catch_unwind(AssertUnwindSafe(|| callback(args.clone())));
                    if result.is_err() {
                        eprintln!("事件监听器执行失败：{key} / {event}");
                    }
                }
            }

            None
        }
        ServerMessage::Data { path, data } => {
            let key = path_key(&path);
            let listeners = {
                let mut shared = lock_shared(shared);
                match shared.buses.get_mut(&key) {
                    Some(bus) => {
                        bus.data = Some(data.clone());
                        bus.data_listeners
                            .iter()
                            .map(|entry| entry.callback.clone())
                            .collect::<Vec<_>>()
                    }
                    None => Vec::new(),
                }
            };

            for callback in listeners {
                let result = std::panic::catch_unwind(AssertUnwindSafe(|| callback(&data)));
                if result.is_err() {
                    eprintln!("数据监听器执行失败：{key}");
                }
            }

            None
        }
        ServerMessage::Result {
            id,
            is_error,
            data,
            error,
        } => {
            let call = lock_shared(shared).pending.remove(&id);
            if let Some(call) = call {
                let result = if is_error {
                    Err(error
                        .map(value_message)
                        .unwrap_or_else(|| "调用失败".to_string()))
                } else {
                    Ok(data.unwrap_or(Value::Null))
                };

                if let Some(tag) = call.tag
                    && let Err(message) = &result
                {
                    emit_invoke_error(shared, &tag, message);
                }

                if let Some(responder) = call.responder {
                    let _ = responder.send(result);
                }
            }
            None
        }
        ServerMessage::Call {
            id,
            path,
            name,
            args,
        } => {
            let key = path_key(&path);
            let handler = {
                let shared = lock_shared(shared);
                match shared.buses.get(&key) {
                    None => Err(format!("No bus found for path {key}")),
                    Some(bus) => bus
                        .handlers
                        .get(&name)
                        .cloned()
                        .ok_or_else(|| format!("No handler for method \"{name}\"")),
                }
            };

            match handler {
                Ok(handler) => {
                    let outbox = outbox.clone();
                    tokio::spawn(async move {
                        let result = AssertUnwindSafe(handler(args)).catch_unwind().await;
                        let message = match result {
                            Ok(Ok(data)) => ClientMessage::Result {
                                id,
                                is_error: false,
                                data: Some(data),
                                error: None,
                            },
                            Ok(Err(error)) => ClientMessage::Result {
                                id,
                                is_error: true,
                                data: None,
                                error: Some(Value::String(error)),
                            },
                            Err(_) => ClientMessage::Result {
                                id,
                                is_error: true,
                                data: None,
                                error: Some(json!("客户端函数执行失败")),
                            },
                        };
                        let _ = outbox.send(message);
                    });
                    None
                }
                Err(message) => Some(ClientMessage::Result {
                    id,
                    is_error: true,
                    data: None,
                    error: Some(Value::String(message)),
                }),
            }
        }
        ServerMessage::Ping => None,
    }
}

async fn run(url: String, mut cmds: UnboundedReceiver<Command>, shared: Arc<Mutex<Shared>>) {
    let mut attached: Vec<Vec<String>> = Vec::new();
    let mut attempt: u32 = 0;

    loop {
        let closed = lock_shared(&shared).closed;
        if closed || cmds.is_closed() {
            reject_all_pending(
                &shared,
                if closed {
                    "Client closed"
                } else {
                    "WebSocket closed"
                },
            );
            return;
        }

        // 断线期间的命令：attach/detach 只更新本地状态，invoke 立即失败。
        while let Ok(cmd) = cmds.try_recv() {
            match cmd {
                Command::Attach(path) => {
                    if !attached.contains(&path) {
                        attached.push(path);
                    }
                }
                Command::Detach(path) => attached.retain(|item| item != &path),
                Command::Invoke { id, .. } => {
                    reject_pending_id(&shared, &id, "WebSocket is not connected");
                }
                Command::Close => {
                    reject_all_pending(&shared, "Client closed");
                    return;
                }
            }
        }

        let (ws, _) = match connect_async(url.as_str()).await {
            Ok(result) => {
                attempt = 0;
                result
            }
            Err(err) => {
                emit_disconnected(&shared, &err.to_string());
                attempt = attempt.saturating_add(1).min(10);
                let delay_ms = 500u64.saturating_mul(1u64 << attempt.min(5)).min(5000);
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                continue;
            }
        };

        if lock_shared(&shared).closed {
            reject_all_pending(&shared, "Client closed");
            return;
        }

        emit_connected(&shared);
        let (mut sink, mut stream) = ws.split();
        // 服务端 `call` 的异步 handler 通过这个队列把 result 交回连接循环。
        let (out_tx, mut out_rx) = unbounded_channel::<ClientMessage>();

        let mut connection_ok = true;
        for path in &attached {
            let msg = ClientMessage::Attach { path: path.clone() };
            if send_json(&mut sink, &msg).await.is_err() {
                connection_ok = false;
                break;
            }
        }
        if !connection_ok {
            emit_disconnected(&shared, "发送 attach 失败");
            tokio::time::sleep(Duration::from_millis(500)).await;
            continue;
        }

        let mut last_seen = Instant::now();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
        let mut shutdown = false;
        let mut reason = "connection closed".to_string();

        loop {
            tokio::select! {
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            last_seen = Instant::now();
                            match serde_json::from_str::<ServerMessage>(text.as_str()) {
                                Ok(message) => {
                                    if let Some(reply) = handle_server_message(
                                        message,
                                        &shared,
                                        &out_tx,
                                    )
                                        && send_json(&mut sink, &reply).await.is_err() {
                                            reason = "发送 call 回复失败".into();
                                            break;
                                        }
                                }
                                Err(err) => eprintln!("无法解析服务端消息：{err}"),
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            last_seen = Instant::now();
                            let _ = sink.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Pong(_))) => {
                            last_seen = Instant::now();
                        }
                        Some(Ok(Message::Close(_))) => {
                            reason = "服务端关闭连接".into();
                            break;
                        }
                        Some(Ok(_)) => {
                            last_seen = Instant::now();
                        }
                        Some(Err(err)) => {
                            reason = format!("WebSocket 错误：{err}");
                            break;
                        }
                        None => break,
                    }
                }
                reply = out_rx.recv() => {
                    if let Some(reply) = reply
                        && send_json(&mut sink, &reply).await.is_err() {
                            reason = "发送 call 回复失败".into();
                            break;
                        }
                }
                command = cmds.recv() => {
                    match command {
                        Some(Command::Attach(path)) => {
                            if !attached.contains(&path) {
                                attached.push(path.clone());
                            }
                            let msg = ClientMessage::Attach { path };
                            if send_json(&mut sink, &msg).await.is_err() {
                                reason = "发送 attach 失败".into();
                                break;
                            }
                        }
                        Some(Command::Detach(path)) => {
                            attached.retain(|item| item != &path);
                            let msg = ClientMessage::Detach { path };
                            if send_json(&mut sink, &msg).await.is_err() {
                                reason = "发送 detach 失败".into();
                                break;
                            }
                        }
                        Some(Command::Invoke { id, path, name, args }) => {
                            // 断线清理可能已经把这次调用 reject 掉；不要重连后再偷偷发送。
                            if !lock_shared(&shared).pending.contains_key(&id) {
                                continue;
                            }
                            let msg = ClientMessage::Invoke { id, path, name, args };
                            if send_json(&mut sink, &msg).await.is_err() {
                                reason = "发送 invoke 失败".into();
                                break;
                            }
                        }
                        Some(Command::Close) => {
                            shutdown = true;
                            reason = "Client closed".into();
                            break;
                        }
                        None => {
                            shutdown = true;
                            reason = "Client closed".into();
                            break;
                        }
                    }
                }
                _ = heartbeat.tick() => {
                    if last_seen.elapsed() > Duration::from_secs(15) {
                        reason = "心跳超时".into();
                        break;
                    }
                }
            }
        }

        reject_all_pending(&shared, &reason);
        if !shutdown {
            emit_disconnected(&shared, &reason);
        }
        if shutdown || cmds.is_closed() || lock_shared(&shared).closed {
            return;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
