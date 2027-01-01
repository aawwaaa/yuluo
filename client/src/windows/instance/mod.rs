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
mod composer;
mod drop;
mod events;
mod expiry;
mod hotkey;
mod lifecycle;
mod model;
mod pet;
mod placement;
mod uploads;
mod window;
mod x11;

use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::{Rc, Weak};
use std::sync::mpsc::{Receiver, Sender};

use slint::{ComponentHandle, Timer, VecModel};

use crate::client::content::ResolvedMessage;
use crate::client::protocol::InstanceData;
use crate::client::{ClientBus, Subscription};
use crate::config::{Config, WindowState};
use crate::{ComposerItem, ComposerUpload, ConversationLine, InstanceWindow};

use placement::Rect;
use x11::X11;

/// 网络回调运行在 tokio 线程；所有 UI 更新统一通过这个事件通道回到主线程。
enum InstanceEvent {
    Connected,
    Disconnected(String),
    Data(InstanceData),
    Message(ResolvedMessage),
    SendError(String),
    FilesPicked {
        paths: Vec<PathBuf>,
        anchor: composer::ComposerAnchor,
    },
    FilePickerFailed(String),
    CaptureFailed(String),
    UploadPreview {
        upload_id: i32,
        bytes: Vec<u8>,
        format: Option<String>,
    },
    UploadProgress {
        upload_id: i32,
        progress: f32,
    },
    UploadFinished {
        upload_id: i32,
        result: Result<String, crate::client::resource::UploadError>,
    },
}

/// Instance 窗口的两种形态。
#[derive(Clone, Debug)]
pub enum Shell {
    /// 桌宠壳：无边框、贴角、passive/active 状态机。
    Pet,
    /// 普通窗口壳：由托盘/菜单打开，显示指定实例。
    Window { instance: String },
}

/// 一个 Instance 窗口（桌宠壳或普通窗口）。
///
/// 字段按职能分给各子模块里的 `impl InstanceView` 使用。
pub struct InstanceView {
    ui: InstanceWindow,
    config: Config,
    /// 实例名（path 的第二段）。
    instance: String,
    pet_shell: bool,
    /// 普通窗口壳被关闭时的回调；由 `App` 注册，用来把窗口从注册表里摘掉。
    close_hook: RefCell<Option<Box<dyn FnOnce()>>>,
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
    last_sent: RefCell<Option<composer::ComposerSnapshot>>,
    composer: RefCell<composer::ComposerState>,
    composer_model: Rc<VecModel<ComposerItem>>,
    upload_model: Rc<VecModel<ComposerUpload>>,
    uploads: RefCell<Vec<uploads::UploadEntry>>,
    next_upload_id: Cell<i32>,
    composer_focused: Cell<bool>,
    focused_composer_item: Cell<Option<i32>>,
    drag: RefCell<drop::DropState>,
    pending_drops: RefCell<Vec<PathBuf>>,
    last_cursor: Cell<(f32, f32)>,
    self_weak: RefCell<Weak<InstanceView>>,
    pump_timer: Timer,
    auto_passive_timer: Timer,
    error_timer: Timer,
    save_timer: Timer,
    attr_retries: Cell<u32>,
    scroll_retries: Cell<u8>,
    stick_to_bottom: Cell<bool>,
}

impl InstanceView {
    /// 注册“窗口壳被关闭”的回调：`App` 用它把窗口从注册表里摘掉。
    pub fn set_close_hook(&self, hook: Box<dyn FnOnce()>) {
        *self.close_hook.borrow_mut() = Some(hook);
    }

    /// 调用并清空关闭回调。
    ///
    /// 不能在 `on_close_requested` 里直接 Drop 自己：回调栈还在组件内部，
    /// 由 `App` 通过 `invoke_from_event_loop` 延后到本轮事件之后。
    pub(super) fn invoke_close_hook(&self) {
        if let Some(hook) = self.close_hook.borrow_mut().take() {
            hook();
        }
    }

    /// 托盘/菜单入口：把窗口显示出来并聚焦；pet 壳进入 active 态。
    pub fn show_and_focus(&self) {
        if !self.ui.window().is_visible()
            && let Err(err) = self.ui.show()
        {
            eprintln!("显示 Instance 窗口失败：{err}");
        }
        if self.pet_shell {
            self.activate();
        } else {
            pet::focus(self.ui.window());
        }
    }
}
