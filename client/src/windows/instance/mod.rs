//! Instance 窗口：桌宠模式与普通窗口模式共用的 Slint 界面。
//!
//! 具体职能拆在子模块里：
//!
//! - `lifecycle`：构造、启动、运行，以及退出前的状态保存。
//! - `callbacks`：Slint 回调接线，以及错误提示的显示与消失。
//! - `window`：winit 窗口事件、贴角定位与位置持久化。
//! - `events`：后端事件通道、数据/消息渲染与用户发送。
//! - `expiry`：消息到期淡出与移除。
//! - `activation`：passive/active 状态机、点击穿透与焦点交接。
//! - `hotkey`：全局快捷键（KGlobalAccel / XGrabKey）。
//! - `model` / `pet` / `placement` / `x11`：纯函数与平台封装。

mod activation;
mod callbacks;
mod events;
mod expiry;
mod hotkey;
mod lifecycle;
mod model;
mod pet;
mod placement;
mod window;
mod x11;

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use std::sync::mpsc::{Receiver, Sender};

use slint::{Timer, VecModel};

use crate::client::protocol::{InstanceData, InstanceMessage};
use crate::client::{ClientBus, Subscription};
use crate::config::{Config, WindowState};
use crate::{ConversationLine, InstanceWindow};

use placement::Rect;
use x11::X11;

/// 网络回调运行在 tokio 线程；所有 UI 更新统一通过这个事件通道回到主线程。
enum InstanceEvent {
    Connected,
    Disconnected(String),
    Data(InstanceData),
    Message(InstanceMessage),
    SendError(String),
}

/// 一个 Instance 窗口（桌宠壳或普通窗口）。
///
/// 字段按职能分给各子模块里的 `impl InstanceView` 使用。
pub struct InstanceView {
    ui: InstanceWindow,
    config: Config,
    pet_shell: bool,
    bus: ClientBus,
    events: RefCell<Receiver<InstanceEvent>>,
    events_tx: Sender<InstanceEvent>,
    runtime: tokio::runtime::Handle,
    /// 单调时钟起点；消息自动移除的 deadline 以它为零点。
    epoch: std::time::Instant,
    _data_subscription: Subscription,
    _message_subscription: Subscription,
    _connected_subscription: Subscription,
    _disconnected_subscription: Subscription,
    x11: Option<X11>,
    window_state: RefCell<WindowState>,
    lines: Rc<VecModel<ConversationLine>>,
    data: RefCell<InstanceData>,
    active: Cell<bool>,
    prev_focus: Cell<Option<u32>>,
    work: RefCell<Option<Rect>>,
    offsets: Cell<(i32, i32)>,
    hotkey: RefCell<Option<hotkey::Hotkey>>,
    last_sent: RefCell<Option<String>>,
    self_weak: RefCell<Weak<InstanceView>>,
    pump_timer: Timer,
    auto_passive_timer: Timer,
    error_timer: Timer,
    save_timer: Timer,
    attr_retries: Cell<u32>,
    scroll_retries: Cell<u8>,
    stick_to_bottom: Cell<bool>,
}
