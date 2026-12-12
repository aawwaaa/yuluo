//! 应用状态：窗口注册表、托盘、实例列表与退出流程。
//!
//! `main` 只负责选后端、建 tokio runtime 和跑事件循环；所有“哪个窗口开着、
//! 托盘点了什么、实例列表有什么”都收敛到这里。Slint 组件只能在 UI 线程
//! 创建，所以本模块的方法都只在 UI 线程调用（网络回调经
//! `slint::invoke_from_event_loop` 回到 UI 线程再用 `App`）。

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};

use slint::{ModelRc, SharedString, VecModel};

use crate::client::protocol::InstanceManagerData;
use crate::client::{ClientBus, ClientHandle, Subscription};
use crate::config::{Config, WindowState};
use crate::tray::Tray;
use crate::windows::{ConfigView, InstanceView, Shell};

thread_local! {
    /// 当前进程唯一的 `App`（只在 UI 线程读写）。
    ///
    /// 网络回调运行在 tokio 线程，拿不到 `Rc<App>`；它们先调
    /// `slint::invoke_from_event_loop` 回到 UI 线程，再用 `App::current()`
    /// 取到实例。
    static CURRENT: RefCell<Weak<App>> = RefCell::new(Weak::new());
}

pub struct App {
    /// 当前生效的配置。配置窗口保存成功后更新；之后新建的窗口用新配置。
    config: Rc<RefCell<Config>>,
    window_state: RefCell<WindowState>,
    client: ClientHandle,
    runtime: tokio::runtime::Handle,
    /// 桌宠窗口（`pet.enabled = true` 时存在）。
    pet: RefCell<Option<Rc<InstanceView>>>,
    /// 普通窗口：实例名 → 视图。关闭时从表里摘掉。
    instances: RefCell<HashMap<String, Rc<InstanceView>>>,
    config_view: RefCell<Option<Rc<ConfigView>>>,
    tray: RefCell<Option<Tray>>,
    /// 实例名，来自 `["inst"]` 的 data。
    instance_names: RefCell<Vec<String>>,
    /// 托盘菜单绑定的模型；实例列表变化时原地更新。
    instance_models: Rc<VecModel<SharedString>>,
    /// `["inst"]` 的 Bus；只为了保持订阅存活。
    manager: ClientBus,
    manager_subscription: RefCell<Option<Subscription>>,
    self_weak: RefCell<Weak<App>>,
    quitting: Cell<bool>,
}

impl App {
    /// UI 线程上的唯一实例（网络回调回到 UI 线程后使用）。
    pub fn current() -> Option<Rc<App>> {
        CURRENT.with(|slot| slot.borrow().upgrade())
    }

    pub fn new(
        config: Config,
        window_state: WindowState,
        client: ClientHandle,
        runtime: tokio::runtime::Handle,
    ) -> Result<Rc<Self>, slint::PlatformError> {
        let manager = client.attach(vec!["inst".to_string()]);
        let instance_models = Rc::new(VecModel::from(Vec::<SharedString>::new()));

        let app = Rc::new(Self {
            config: Rc::new(RefCell::new(config)),
            window_state: RefCell::new(window_state),
            client,
            runtime,
            pet: RefCell::new(None),
            instances: RefCell::new(HashMap::new()),
            config_view: RefCell::new(None),
            tray: RefCell::new(None),
            instance_names: RefCell::new(Vec::new()),
            instance_models,
            manager,
            manager_subscription: RefCell::new(None),
            self_weak: RefCell::new(Weak::new()),
            quitting: Cell::new(false),
        });
        *app.self_weak.borrow_mut() = Rc::downgrade(&app);
        CURRENT.with(|slot| *slot.borrow_mut() = Rc::downgrade(&app));

        // 实例列表来自 tokio 线程，必须回到 UI 线程再改模型。
        let subscription = app.manager.on_data(move |data| {
            let Ok(manager_data) = serde_json::from_value::<InstanceManagerData>(data.clone())
            else {
                eprintln!("实例列表解析失败：{data}");
                return;
            };
            let names = manager_data.names();
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(app) = App::current() {
                    app.set_instance_names(names);
                }
            });
        });
        *app.manager_subscription.borrow_mut() = Some(subscription);

        Ok(app)
    }

    /// 建托盘、建桌宠；没有桌宠也没有托盘时至少开一个普通窗口。
    pub fn start(self: &Rc<Self>) -> Result<(), slint::PlatformError> {
        if let Err(err) = self.create_tray() {
            eprintln!("托盘不可用：{err}");
        }

        if self.config.borrow().pet.enabled
            && let Err(err) = self.create_pet()
        {
            eprintln!("创建桌宠失败：{err}");
        }

        if self.pet.borrow().is_none() && self.tray.borrow().is_none() {
            eprintln!("桌宠与托盘都不可用，打开默认实例窗口");
            let name = self.config.borrow().pet.pinned_instance.clone();
            self.open_instance(&name);
        }

        Ok(())
    }

    /// 事件循环退出后的收尾：保存桌宠位置、断开连接。
    pub fn shutdown(&self) {
        self.save_pet_state();
        self.client.close();
    }

    fn save_pet_state(&self) {
        if let Some(pet) = self.pet.borrow().as_ref() {
            pet.save_now();
        }
    }

    fn create_tray(self: &Rc<Self>) -> Result<(), slint::PlatformError> {
        let tray = Tray::new(ModelRc::new(self.instance_models.clone()))?;

        let weak = Rc::downgrade(self);
        tray.ui().on_activate_requested(move || {
            if let Some(app) = weak.upgrade() {
                app.on_tray_clicked();
            }
        });

        let weak = Rc::downgrade(self);
        tray.ui().on_open_instance(move |name| {
            if let Some(app) = weak.upgrade() {
                app.open_instance(&name);
            }
        });

        let weak = Rc::downgrade(self);
        tray.ui().on_open_config(move || {
            if let Some(app) = weak.upgrade() {
                app.open_config();
            }
        });

        let weak = Rc::downgrade(self);
        tray.ui().on_quit(move || {
            if let Some(app) = weak.upgrade() {
                app.quit();
            }
        });

        tray.show()?;
        *self.tray.borrow_mut() = Some(tray);
        Ok(())
    }

    fn create_pet(self: &Rc<Self>) -> Result<(), slint::PlatformError> {
        let config = self.config.borrow().clone();
        let window_state = self.window_state.borrow().clone();
        let view = InstanceView::new(
            config,
            window_state,
            self.client.clone(),
            self.runtime.clone(),
            Shell::Pet,
        )?;
        *self.pet.borrow_mut() = Some(view.clone());
        view.start();
        Ok(())
    }

    /// 托盘左键：桌面环境若是发送 Activate（而不是直接弹出菜单），就激活桌宠。
    ///
    /// KDE 等桌面在有菜单时左键也会弹原生菜单，此时这个回调不会被调用；
    /// 没有桌宠时自然什么都不做（菜单由宿主负责弹出）。
    fn on_tray_clicked(&self) {
        if let Some(pet) = self.pet.borrow().as_ref() {
            pet.show_and_focus();
        }
    }

    /// 打开（或聚焦）某个实例的普通窗口。
    pub fn open_instance(self: &Rc<Self>, name: &str) {
        if let Some(view) = self.instances.borrow().get(name) {
            view.show_and_focus();
            return;
        }

        let config = self.config.borrow().clone();
        let shell = Shell::Window {
            instance: name.to_string(),
        };
        let view = match InstanceView::new(
            config,
            WindowState::default(),
            self.client.clone(),
            self.runtime.clone(),
            shell,
        ) {
            Ok(view) => view,
            Err(err) => {
                eprintln!("打开实例窗口失败（{name}）：{err}");
                return;
            }
        };

        // 窗口壳关闭时把自己从注册表摘掉。回调里不能直接 Drop 组件，
        // 所以延后到本轮事件之后执行。
        let owned = name.to_string();
        view.set_close_hook(Box::new(move || {
            let owned = owned.clone();
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(app) = App::current() {
                    app.instances.borrow_mut().remove(&owned);
                }
            });
        }));

        self.instances
            .borrow_mut()
            .insert(name.to_string(), view.clone());
        view.start();
    }

    /// 打开（或聚焦）配置窗口。
    pub fn open_config(self: &Rc<Self>) {
        if let Some(view) = self.config_view.borrow().as_ref() {
            view.show_window();
            return;
        }

        let view = match ConfigView::new(self.config.clone()) {
            Ok(view) => view,
            Err(err) => {
                eprintln!("打开配置窗口失败：{err}");
                return;
            }
        };

        view.set_close_hook(Box::new(move || {
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(app) = App::current() {
                    *app.config_view.borrow_mut() = None;
                }
            });
        }));

        *self.config_view.borrow_mut() = Some(view.clone());
        view.start();
    }

    /// 实例列表变化：更新托盘的原生菜单（模型驱动）。
    fn set_instance_names(&self, names: Vec<String>) {
        if *self.instance_names.borrow() == names {
            return;
        }
        *self.instance_names.borrow_mut() = names;

        let names = self.instance_names.borrow();
        self.instance_models.set_vec(
            names
                .iter()
                .map(|name| SharedString::from(name.as_str()))
                .collect::<Vec<_>>(),
        );
    }

    /// 退出：先存桌宠位置，再关连接、退出事件循环。
    pub fn quit(&self) {
        if self.quitting.replace(true) {
            return;
        }
        self.save_pet_state();
        self.client.close();
        if let Err(err) = slint::quit_event_loop() {
            eprintln!("退出事件循环失败：{err}");
        }
    }
}
