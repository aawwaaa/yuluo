use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use super::protocol::{ClientMessage, ServerMessage, path_key};

#[derive(Debug)]
pub enum ClientEvent {
    Connected,
    Disconnected(String),
    Data {
        key: String,
        data: Value,
    },
    Event {
        key: String,
        event: String,
        args: Vec<Value>,
    },
    InvokeError {
        tag: String,
        message: String,
    },
}

enum Command {
    Attach(Vec<String>),
    Detach(Vec<String>),
    Invoke {
        path: Vec<String>,
        name: String,
        args: Vec<Value>,
        tag: Option<String>,
    },
}

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = SplitSink<Ws, Message>;

#[derive(Clone)]
pub struct ClientHandle {
    tx: UnboundedSender<Command>,
}

impl ClientHandle {
    pub fn attach(&self, path: Vec<String>) {
        let _ = self.tx.send(Command::Attach(path));
    }

    pub fn detach(&self, path: Vec<String>) {
        let _ = self.tx.send(Command::Detach(path));
    }

    pub fn invoke(&self, path: Vec<String>, name: &str, args: Vec<Value>, tag: Option<&str>) {
        let _ = self.tx.send(Command::Invoke {
            path,
            name: name.to_string(),
            args,
            tag: tag.map(str::to_string),
        });
    }
}

pub fn spawn(
    handle: &tokio::runtime::Handle,
    url: String,
    events: Sender<ClientEvent>,
) -> ClientHandle {
    let (tx, rx) = unbounded_channel();
    handle.spawn(run(url, events, rx));
    ClientHandle { tx }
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

fn handle_server_message(
    msg: ServerMessage,
    events: &Sender<ClientEvent>,
    pending: &mut HashMap<String, Option<String>>,
) -> Option<ClientMessage> {
    match msg {
        ServerMessage::Event { path, event, args } => {
            let _ = events.send(ClientEvent::Event {
                key: path_key(&path),
                event,
                args,
            });
            None
        }
        ServerMessage::Data { path, data } => {
            let _ = events.send(ClientEvent::Data {
                key: path_key(&path),
                data,
            });
            None
        }
        ServerMessage::Result {
            id,
            is_error,
            data: _,
            error,
        } => {
            if let Some(Some(tag)) = pending.remove(&id)
                && is_error
            {
                let message = error
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "调用失败".to_string());
                let _ = events.send(ClientEvent::InvokeError { tag, message });
            }
            None
        }
        ServerMessage::Call { id, .. } => Some(ClientMessage::Result {
            id,
            is_error: true,
            data: None,
            error: Some(json!("No handler")),
        }),
        ServerMessage::Ping => None,
    }
}

async fn run(url: String, events: Sender<ClientEvent>, mut cmds: UnboundedReceiver<Command>) {
    let mut attached: Vec<Vec<String>> = Vec::new();
    let mut pending: HashMap<String, Option<String>> = HashMap::new();
    let mut attempt: u32 = 0;

    loop {
        if cmds.is_closed() {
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
                Command::Invoke { tag, .. } => {
                    if let Some(tag) = tag {
                        let _ = events.send(ClientEvent::InvokeError {
                            tag,
                            message: "WebSocket is not connected".into(),
                        });
                    }
                }
            }
        }

        let (ws, _) = match connect_async(url.as_str()).await {
            Ok(result) => {
                attempt = 0;
                result
            }
            Err(err) => {
                let _ = events.send(ClientEvent::Disconnected(err.to_string()));
                attempt = attempt.saturating_add(1).min(10);
                let delay_ms = 500u64.saturating_mul(1u64 << attempt.min(5)).min(5000);
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                continue;
            }
        };

        let _ = events.send(ClientEvent::Connected);
        let (mut sink, mut stream) = ws.split();

        let mut connection_ok = true;
        for path in &attached {
            let msg = ClientMessage::Attach { path: path.clone() };
            if send_json(&mut sink, &msg).await.is_err() {
                connection_ok = false;
                break;
            }
        }
        if !connection_ok {
            let _ = events.send(ClientEvent::Disconnected("发送 attach 失败".into()));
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
                                    if let Some(reply) = handle_server_message(message, &events, &mut pending)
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
                        Some(Command::Invoke { path, name, args, tag }) => {
                            let id = next_id();
                            pending.insert(id.clone(), tag);
                            let msg = ClientMessage::Invoke { id, path, name, args };
                            if send_json(&mut sink, &msg).await.is_err() {
                                reason = "发送 invoke 失败".into();
                                break;
                            }
                        }
                        None => {
                            shutdown = true;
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

        for (_, tag) in pending.drain() {
            if let Some(tag) = tag {
                let _ = events.send(ClientEvent::InvokeError {
                    tag,
                    message: reason.clone(),
                });
            }
        }

        let _ = events.send(ClientEvent::Disconnected(reason));
        if shutdown || cmds.is_closed() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
