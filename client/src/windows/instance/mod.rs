mod model;
mod pet;
mod placement;
mod x11;

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use std::sync::mpsc::{Receiver, Sender, TryRecvError};
use std::time::Duration;

use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager};
use serde_json::Value;
use slint::winit_030::{EventResult, WinitWindowAccessor, winit};
use slint::{
    ComponentHandle, LogicalPosition, LogicalSize, Model, SharedString, Timer, TimerMode, VecModel,
};

use crate::client::protocol::{InstanceData, InstanceMessage, path_key};
use crate::client::{ClientHandle, Subscription};
use crate::config::{Config, WindowState};
use crate::{ConversationLine, InstanceRole, InstanceWindow};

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

pub struct InstanceView {
    ui: InstanceWindow,
    config: Config,
    pet_shell: bool,
    path: Vec<String>,
    client: ClientHandle,
    events: RefCell<Receiver<InstanceEvent>>,
    events_tx: Sender<InstanceEvent>,
    runtime: tokio::runtime::Handle,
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
    hotkey_manager: RefCell<Option<GlobalHotKeyManager>>,
    hotkey_ok: Cell<bool>,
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

impl InstanceView {
    pub fn new(
        config: Config,
        window_state: WindowState,
        client: ClientHandle,
        runtime: tokio::runtime::Handle,
    ) -> Result<Rc<Self>, slint::PlatformError> {
        let path = vec!["inst".to_string(), config.pet.pinned_instance.clone()];
        let path_key = path_key(&path);

        let (events_tx, events_rx) = std::sync::mpsc::channel();

        let data_subscription = {
            let tx = events_tx.clone();
            let error_key = path_key.clone();
            client.on_data(path.clone(), move |data| {
                match serde_json::from_value::<InstanceData>(data.clone()) {
                    Ok(data) => {
                        let _ = tx.send(InstanceEvent::Data(data));
                    }
                    Err(err) => eprintln!("InstanceData 解析失败（{error_key}）：{err}"),
                }
            })
        };
        let message_subscription = {
            let tx = events_tx.clone();
            client.on(path.clone(), "message", move |args| {
                if let Some(arg) = args.first() {
                    match serde_json::from_value::<InstanceMessage>(arg.clone()) {
                        Ok(message) => {
                            let _ = tx.send(InstanceEvent::Message(message));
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

        let pet_shell = config.pet.enabled;
        let lines = Rc::new(VecModel::from(Vec::<ConversationLine>::new()));
        ui.set_pet(pet_shell);
        ui.set_active(!pet_shell);
        ui.set_compositing(compositing);
        ui.set_passive_opacity(config.pet.passive_opacity);
        ui.set_lines(lines.clone().into());
        ui.set_running(false);
        ui.set_status_type(SharedString::from(""));
        ui.set_status_message(SharedString::from(""));
        ui.set_error_text(SharedString::from(""));
        ui.set_draft(SharedString::from(""));
        ui.set_title_text(SharedString::from(format!("inst@{path_key}")));

        let (width, height) = if pet_shell {
            (config.pet.width as f32, config.pet.height as f32)
        } else {
            // 普通窗：不贴角，交给 WM 摆放
            (480.0, 640.0)
        };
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
            pet_shell,
            path,
            client,
            events: RefCell::new(events_rx),
            events_tx,
            runtime,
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
            hotkey_manager: RefCell::new(None),
            hotkey_ok: Cell::new(false),
            last_sent: RefCell::new(None),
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
            self.setup_hotkey();
        }

        let pet_shell = self.pet_shell;
        self.ui.window().on_close_requested(move || {
            if pet_shell {
                slint::CloseRequestResponse::HideWindow
            } else {
                let _ = slint::quit_event_loop();
                slint::CloseRequestResponse::HideWindow
            }
        });
        self.client.attach(self.path.clone());

        self.start_timers();
        if let Err(err) = self.ui.show() {
            eprintln!("显示 Instance 窗口失败：{err}");
        }

        if !self.pet_shell {
            eprintln!("pet 已关闭，Instance 以普通窗口启动");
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
        } else if self.hotkey_ok.get() {
            self.passivate();
            eprintln!("Instance 桌宠已启动；Super+Shift+Y 激活/收起对话");
        } else {
            eprintln!("全局快捷键不可用，窗口以激活态启动（Esc/自动收起已禁用）");
            self.activate();
        }
    }

    pub fn run(self: &Rc<Self>) -> Result<(), slint::PlatformError> {
        self.ui.run()
    }

    pub fn save_now(&self) {
        let (offset_x, offset_y) = self.offsets.get();
        let mut state = self.window_state.borrow_mut();
        state.pet.offset_x = Some(offset_x);
        state.pet.offset_y = Some(offset_y);
        state.save();
    }

    fn register_callbacks(self: &Rc<Self>) {
        let weak = self.self_weak.borrow().clone();

        let w = weak.clone();
        self.ui.on_send(move || {
            if let Some(view) = w.upgrade() {
                view.on_send();
            }
        });

        let w = weak.clone();
        self.ui.on_drag_window(move || {
            if let Some(view) = w.upgrade()
                && view.active.get()
            {
                pet::drag(view.ui.window());
            }
        });

        let w = weak.clone();
        self.ui.on_open_detail(move || {
            if let Some(view) = w.upgrade() {
                view.show_error("Detail 窗口尚未实现".into());
            }
        });

        let w = weak.clone();
        self.ui.on_activity(move || {
            if let Some(view) = w.upgrade() {
                view.note_activity();
            }
        });

        let w = weak.clone();
        self.ui.on_request_passive(move || {
            if let Some(view) = w.upgrade() {
                view.request_passive();
            }
        });

        let w = weak;
        self.ui.on_scroll_position(move |at_bottom| {
            if let Some(view) = w.upgrade() {
                view.stick_to_bottom.set(at_bottom);
            }
        });
    }

    fn register_window_events(self: &Rc<Self>) {
        let weak = self.self_weak.borrow().clone();
        self.ui
            .window()
            .on_winit_window_event(move |_window, event| {
                if let Some(view) = weak.upgrade() {
                    match event {
                        winit::event::WindowEvent::Resized(_) => view.on_resized(),
                        winit::event::WindowEvent::Moved(position) => {
                            view.on_moved(position.x, position.y)
                        }
                        winit::event::WindowEvent::ScaleFactorChanged { .. } => {
                            view.on_scale_changed()
                        }
                        _ => {}
                    }
                }
                EventResult::Propagate
            });
    }

    fn setup_hotkey(&self) {
        match GlobalHotKeyManager::new() {
            Ok(manager) => {
                let hotkey = HotKey::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyY);
                match manager.register(hotkey) {
                    Ok(()) => {
                        self.hotkey_ok.set(true);
                        *self.hotkey_manager.borrow_mut() = Some(manager);
                    }
                    Err(err) => eprintln!("注册全局快捷键失败：{err}"),
                }
            }
            Err(err) => eprintln!("初始化全局快捷键失败：{err}"),
        }
    }

    fn start_timers(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        self.pump_timer
            .start(TimerMode::Repeated, Duration::from_millis(33), move || {
                if let Some(view) = weak.upgrade() {
                    view.pump();
                }
            });
    }

    fn pump(&self) {
        let events = self.events.borrow();
        loop {
            match events.try_recv() {
                Ok(event) => self.handle_instance_event(event),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => break,
            }
        }
        drop(events);

        while let Ok(event) = GlobalHotKeyEvent::receiver().try_recv() {
            if event.state == global_hotkey::HotKeyState::Pressed {
                self.toggle();
            }
        }

        let scroll_retries = self.scroll_retries.get();
        if scroll_retries > 0 {
            self.ui.invoke_scroll_to_bottom();
            self.scroll_retries.set(scroll_retries - 1);
        }

        if self.attr_retries.get() > 0 {
            self.attr_retries.set(self.attr_retries.get() - 1);
            self.apply_hit_test();
        }
    }

    fn handle_instance_event(&self, event: InstanceEvent) {
        match event {
            InstanceEvent::Connected => eprintln!("已连接实例服务"),
            InstanceEvent::Disconnected(reason) => eprintln!("实例服务断开：{reason}"),
            InstanceEvent::Data(data) => self.apply_data(data),
            InstanceEvent::Message(message) => self.append_message(&message),
            InstanceEvent::SendError(message) => {
                if self.ui.get_draft().is_empty()
                    && let Some(text) = self.last_sent.borrow().clone()
                {
                    self.ui.set_draft(SharedString::from(text));
                }
                self.show_error(format!("发送失败：{message}"));
            }
        }
    }

    fn apply_data(&self, data: InstanceData) {
        self.ui.set_running(data.state != "idle");
        match &data.status_data {
            Some(status) => {
                self.ui
                    .set_status_type(SharedString::from(status.kind.clone()));
                self.ui
                    .set_status_message(SharedString::from(status.message.clone()));
            }
            None => {
                self.ui.set_status_type(SharedString::from(""));
                self.ui.set_status_message(SharedString::from(""));
            }
        }
        *self.data.borrow_mut() = data;
    }

    fn append_message(&self, message: &InstanceMessage) {
        let role = model::role_for(&message.role);
        let show_role = if role == InstanceRole::Info {
            false
        } else if self.lines.row_count() == 0 {
            true
        } else {
            self.lines
                .row_data(self.lines.row_count() - 1)
                .map(|line| line.role != role)
                .unwrap_or(true)
        };

        self.lines.push(model::make_line(message, show_role));
        while self.lines.row_count() > self.config.pet.max_lines {
            self.lines.remove(0);
        }
        if let Some(mut first) = self.lines.row_data(0)
            && first.role != InstanceRole::Info
            && !first.show_role
        {
            first.show_role = true;
            self.lines.set_row_data(0, first);
        }
        if self.stick_to_bottom.get() {
            // 新行要等下一帧布局完成，多等两帧再贴底。
            self.scroll_retries.set(3);
        }
        if self.active.get() {
            self.note_activity();
        }
    }

    fn on_send(&self) {
        let text = self.ui.get_draft().to_string();
        *self.last_sent.borrow_mut() = Some(text.clone());

        let future =
            self.client
                .invoke_value(self.path.clone(), "message", vec![Value::String(text)]);
        let tx = self.events_tx.clone();
        self.runtime.spawn(async move {
            if let Err(message) = future.await {
                let _ = tx.send(InstanceEvent::SendError(message));
            }
        });

        self.ui.set_draft(SharedString::from(""));
        self.ui.invoke_focus_input();
        self.stick_to_bottom.set(true);
        self.scroll_retries.set(3);
        self.note_activity();
    }

    fn show_error(&self, message: String) {
        self.ui.set_error_text(SharedString::from(message));
        let weak = self.self_weak.borrow().clone();
        self.error_timer.stop();
        self.error_timer
            .start(TimerMode::SingleShot, Duration::from_secs(3), move || {
                if let Some(view) = weak.upgrade() {
                    view.ui.set_error_text(SharedString::from(""));
                }
            });
    }

    fn note_activity(&self) {
        if self.active.get() {
            self.arm_auto_passive();
        }
    }

    fn arm_auto_passive(&self) {
        let secs = self.config.pet.auto_passive_secs;
        if !self.pet_shell || secs == 0 || !self.hotkey_ok.get() || !self.active.get() {
            return;
        }
        let weak = self.self_weak.borrow().clone();
        self.auto_passive_timer.stop();
        self.auto_passive_timer.start(
            TimerMode::SingleShot,
            Duration::from_secs(secs),
            move || {
                if let Some(view) = weak.upgrade() {
                    view.passivate();
                }
            },
        );
    }

    fn toggle(&self) {
        if !self.pet_shell {
            return;
        }
        if !self.ui.window().is_visible()
            && let Err(err) = self.ui.show()
        {
            eprintln!("显示 Instance 窗口失败：{err}");
        }
        if self.active.get() {
            self.passivate();
        } else {
            self.activate();
        }
    }

    fn activate(&self) {
        if !self.pet_shell {
            return;
        }
        if self.active.get() {
            self.focus_input();
            self.arm_auto_passive();
            return;
        }

        if let Some(x11) = &self.x11 {
            let own = pet::window_id(self.ui.window());
            let focused = x11.focused_window();
            if focused != own {
                self.prev_focus.set(focused);
            }
        }

        self.active.set(true);
        self.ui.set_active(true);
        self.apply_hit_test();
        if !pet::focus(self.ui.window()) {
            self.attr_retries.set(30);
        }
        self.focus_input();
        self.arm_auto_passive();
    }

    fn passivate(&self) {
        if !self.pet_shell {
            return;
        }
        self.ui.invoke_clear_input_focus();
        self.active.set(false);
        self.ui.set_active(false);
        self.auto_passive_timer.stop();
        self.apply_hit_test();

        if let Some(x11) = &self.x11 {
            match self.prev_focus.take() {
                Some(previous) if x11.window_exists(previous) => {
                    x11.set_input_focus(Some(previous));
                }
                _ => x11.set_input_focus(None),
            }
        }
    }

    fn request_passive(&self) {
        if self.pet_shell && self.active.get() && self.hotkey_ok.get() {
            self.passivate();
        }
    }

    fn focus_input(&self) {
        self.ui.invoke_focus_input();
    }

    fn apply_hit_test(&self) {
        let hit_test = !self.pet_shell || !self.config.pet.click_through || self.active.get();
        if pet::set_hit_test(self.ui.window(), hit_test) {
            self.attr_retries.set(0);
        } else {
            self.attr_retries.set(30);
        }
    }

    fn on_resized(&self) {
        self.refresh_placement();
    }

    fn on_scale_changed(&self) {
        self.refresh_placement();
    }

    fn on_moved(&self, x: i32, y: i32) {
        if !self.pet_shell {
            return;
        }
        let Some(work) = *self.work.borrow() else {
            return;
        };
        let scale = self.ui.window().scale_factor().max(0.01);
        let width = self.config.pet.width as f32;
        let height = self.config.pet.height as f32;
        let (offset_x, offset_y) =
            placement::offsets(work, x as f32 / scale, y as f32 / scale, width, height);
        self.offsets.set((offset_x, offset_y));

        let weak = self.self_weak.borrow().clone();
        self.save_timer.stop();
        self.save_timer.start(
            TimerMode::SingleShot,
            Duration::from_millis(500),
            move || {
                if let Some(view) = weak.upgrade() {
                    view.save_now();
                }
            },
        );
    }

    fn refresh_placement(&self) {
        if !self.pet_shell {
            return;
        }
        let scale = self.ui.window().scale_factor();
        let work = placement::logical_workarea(self.x11.as_ref(), &self.config.pet.monitor, scale)
            .or_else(|| pet::fallback_workarea(self.ui.window()));
        if let Some(work) = work {
            let (offset_x, offset_y) = self.offsets.get();
            let (x, y) = placement::pet_position(
                work,
                self.config.pet.width as f32,
                self.config.pet.height as f32,
                offset_x,
                offset_y,
            );
            *self.work.borrow_mut() = Some(work);
            self.ui.window().set_position(LogicalPosition::new(x, y));
        }
        self.apply_hit_test();
    }
}

impl Drop for InstanceView {
    fn drop(&mut self) {
        self.client.detach(self.path.clone());
    }
}
