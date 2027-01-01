//! 窗口的构造、启动、运行，以及退出前的状态保存。

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use slint::{
    ComponentHandle, LogicalPosition, LogicalSize, ModelRc, SharedString, Timer, VecModel,
};

use crate::client::ClientHandle;
use crate::client::content::{ResolvedMessage, http_base_from_url, resolve_content};
use crate::client::protocol::{InstanceData, InstanceMessage, path_key};
use crate::config::{Config, WindowState};
use crate::{ComposerUpload, ConversationLine, InstanceWindow};

use super::composer::ComposerState;
use super::drop::DropState;
use super::x11::X11;
use super::{InstanceEvent, InstanceView, Shell, hotkey, placement};

impl InstanceView {
    pub fn new(
        config: Config,
        window_state: WindowState,
        client: ClientHandle,
        runtime: tokio::runtime::Handle,
        shell: Shell,
    ) -> Result<Rc<Self>, slint::PlatformError> {
        let (instance, pet_shell) = match &shell {
            Shell::Pet => (config.pet.pinned_instance.clone(), true),
            Shell::Window { instance } => (instance.clone(), false),
        };
        let path = vec!["inst".to_string(), instance.clone()];
        let path_key = path_key(&path);
        let bus = client.attach(path);

        let (events_tx, events_rx) = std::sync::mpsc::channel();

        // message 事件先进入这个队列，由 tokio 任务按顺序解析 ContentObject 并加载图片，
        // 再通过 UI event channel 交给主线程。
        let resource_base = http_base_from_url(&config.connection.url);
        let (incoming_tx, mut incoming_rx) =
            tokio::sync::mpsc::unbounded_channel::<InstanceMessage>();
        {
            let tx = events_tx.clone();
            runtime.spawn(async move {
                while let Some(message) = incoming_rx.recv().await {
                    let parts = resolve_content(&message.content, resource_base.as_deref()).await;
                    let resolved = ResolvedMessage {
                        role: message.role,
                        parts,
                    };
                    if tx.send(InstanceEvent::Message(resolved)).is_err() {
                        break;
                    }
                }
            });
        }

        let data_subscription = {
            let tx = events_tx.clone();
            let error_key = path_key.clone();
            bus.on_data(
                move |data| match serde_json::from_value::<InstanceData>(data.clone()) {
                    Ok(data) => {
                        let _ = tx.send(InstanceEvent::Data(data));
                    }
                    Err(err) => eprintln!("InstanceData 解析失败（{error_key}）：{err}"),
                },
            )
        };
        let message_subscription = {
            let tx = incoming_tx;
            bus.on("message", move |args| {
                if let Some(arg) = args.first() {
                    match serde_json::from_value::<InstanceMessage>(arg.clone()) {
                        Ok(message) => {
                            let _ = tx.send(message);
                        }
                        Err(err) => eprintln!("message 事件解析失败：{err}"),
                    }
                }
            })
        };
        let connected_subscription = {
            let tx = events_tx.clone();
            client.on_connected(move || {
                let _ = tx.send(InstanceEvent::Connected);
            })
        };
        let disconnected_subscription = {
            let tx = events_tx.clone();
            client.on_disconnected(move |reason| {
                let _ = tx.send(InstanceEvent::Disconnected(reason.to_string()));
            })
        };

        let ui = InstanceWindow::new()?;
        let x11 = X11::connect();
        let compositing = x11.as_ref().map(X11::compositing).unwrap_or(true);

        let lines = Rc::new(VecModel::from(Vec::<ConversationLine>::new()));
        let composer = ComposerState::new();
        let composer_model = Rc::new(VecModel::from(composer.model_items()));
        let upload_model = Rc::new(VecModel::from(Vec::<ComposerUpload>::new()));
        let first_anchor = composer.first_text_anchor();
        ui.set_pet(pet_shell);
        ui.set_active(!pet_shell);
        ui.set_compositing(compositing);
        ui.set_passive_opacity(config.pet.passive_opacity);
        ui.set_lines(lines.clone().into());
        ui.set_running(false);
        ui.set_status_type(SharedString::from(""));
        ui.set_status_message(SharedString::from(""));
        ui.set_error_text(SharedString::from(""));
        ui.set_composer_items(ModelRc::from(composer_model.clone()));
        ui.set_composer_uploads(ModelRc::from(upload_model.clone()));
        ui.set_action_icon(crate::icon::cap_icon(20).unwrap_or_default());
        ui.set_composer_empty(true);
        ui.set_composer_focused(false);
        ui.set_composer_focus_item(first_anchor.item);
        ui.set_composer_focus_offset(first_anchor.offset as i32);
        ui.set_drop_caret_active(false);
        ui.set_title_text(SharedString::from(format!(
            "inst@{instance}{}",
            if pet_shell { " - pet_shell" } else { "" }
        )));

        let (width, height) = if pet_shell {
            (config.pet.width as f32, config.pet.height as f32)
        } else {
            // 普通窗：不贴角，交给 WM 摆放
            (480.0, 640.0)
        };
        if pet_shell {
            ui.set_pinned_width(width);
            ui.set_pinned_height(height);
        }
        ui.window().set_size(LogicalSize::new(width, height));

        let margin = config.pet.margin;
        let offsets = match (window_state.pet.offset_x, window_state.pet.offset_y) {
            (Some(x), Some(y)) => (x, y),
            _ => (margin, margin),
        };

        let scale = ui.window().scale_factor();
        let work = if pet_shell {
            placement::logical_workarea(x11.as_ref(), &config.pet.monitor, scale)
        } else {
            None
        };
        if let Some(work) = work {
            let (x, y) = placement::pet_position(work, width, height, offsets.0, offsets.1);
            ui.window().set_position(LogicalPosition::new(x, y));
        }

        let startup_focus = x11.as_ref().and_then(|x11| x11.focused_window());

        Ok(Rc::new(Self {
            ui,
            config,
            instance,
            pet_shell,
            close_hook: RefCell::new(None),
            bus,
            events: RefCell::new(events_rx),
            events_tx,
            runtime,
            epoch: std::time::Instant::now(),
            _data_subscription: data_subscription,
            _message_subscription: message_subscription,
            _connected_subscription: connected_subscription,
            _disconnected_subscription: disconnected_subscription,
            x11,
            window_state: RefCell::new(window_state),
            lines,
            data: RefCell::new(InstanceData::default()),
            active: Cell::new(false),
            prev_focus: Cell::new(startup_focus),
            work: RefCell::new(work),
            offsets: Cell::new(offsets),
            hotkey: RefCell::new(None),
            last_sent: RefCell::new(None),
            composer: RefCell::new(composer),
            composer_model,
            upload_model,
            uploads: RefCell::new(Vec::new()),
            next_upload_id: Cell::new(1),
            composer_focused: Cell::new(false),
            focused_composer_item: Cell::new(None),
            drag: RefCell::new(DropState::default()),
            pending_drops: RefCell::new(Vec::new()),
            last_cursor: Cell::new((0.0, 0.0)),
            self_weak: RefCell::new(Weak::new()),
            pump_timer: Timer::default(),
            auto_passive_timer: Timer::default(),
            error_timer: Timer::default(),
            save_timer: Timer::default(),
            attr_retries: Cell::new(0),
            scroll_retries: Cell::new(0),
            stick_to_bottom: Cell::new(true),
        }))
    }

    pub fn start(self: &Rc<Self>) {
        *self.self_weak.borrow_mut() = Rc::downgrade(self);
        self.register_callbacks();
        self.register_window_events();
        if self.pet_shell {
            let hotkey = hotkey::Hotkey::setup(self, &self.runtime);
            *self.hotkey.borrow_mut() = hotkey;
        }

        // 桌宠壳关闭 = 隐藏（托盘还在）；普通窗口壳关闭 = 先从注册表摘掉，
        // 再在本轮事件之后 Drop 自己（回调栈还在组件内部，不能直接 Drop）。
        let pet_shell = self.pet_shell;
        let weak = self.self_weak.borrow().clone();
        self.ui.window().on_close_requested(move || {
            if !pet_shell && let Some(view) = weak.upgrade() {
                view.invoke_close_hook();
            }
            slint::CloseRequestResponse::HideWindow
        });
        self.start_pump_timer();
        if let Err(err) = self.ui.show() {
            eprintln!("显示 Instance 窗口失败：{err}");
        }

        if !self.pet_shell {
            eprintln!(
                "Instance 以普通窗口启动（{instance}）",
                instance = self.instance
            );
            self.apply_hit_test();
            return;
        }

        #[cfg(debug_assertions)]
        let force_active = std::env::var_os("YULUO_DEBUG_ACTIVE").is_some();
        #[cfg(not(debug_assertions))]
        let force_active = false;

        if force_active {
            eprintln!("YULUO_DEBUG_ACTIVE：以激活态启动");
            self.activate();
        } else if self.hotkey.borrow().is_some() {
            self.passivate();
            eprintln!("Instance 桌宠已启动；Super+M 激活/收起对话");
        } else {
            eprintln!("全局快捷键不可用，窗口以激活态启动（Esc/自动收起已禁用）");
            self.activate();
        }
    }

    pub fn save_now(&self) {
        let (offset_x, offset_y) = self.offsets.get();
        let mut state = self.window_state.borrow_mut();
        state.pet.offset_x = Some(offset_x);
        state.pet.offset_y = Some(offset_y);
        state.save();
    }
}
