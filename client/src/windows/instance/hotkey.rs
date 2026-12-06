//! 全局快捷键：后端选择、注册、事件分发与清理都集中在这里。
//!
//! - KDE Wayland：注册到 KGlobalAccel，由 KWin 消费按键。Wayland 下
//!   X11 的 XGrabKey 只能抓到 XWayland 的副本，拦不住发给焦点 Wayland
//!   应用的按键。
//! - X11 / 其它桌面：global-hotkey 的 XGrabKey；事件在 X11 线程回调，
//!   经 Slint 事件循环投递回 UI。
//!
//! 两种后端最终都触发 Slint 的 `hotkey-toggle` callback，由
//! `InstanceView::toggle()` 切换 passive/active。

use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};

use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use slint::ComponentHandle;

use super::InstanceView;
use crate::InstanceWindow;

const COMPONENT: &str = "yuluo";
const ACTION: &str = "toggle_pet";
const COMPONENT_FRIENDLY: &str = "Yuluo";
const ACTION_FRIENDLY: &str = "切换桌宠";

/// Qt::MetaModifier | Qt::Key_M
const SUPER_M: i32 = 0x1000_004D;
/// KGlobalAccel::SetPresent
const SET_PRESENT: u32 = 2;

/// 防止信号清理和 Drop 重复调用 setInactive。
static DEACTIVATED: AtomicBool = AtomicBool::new(false);

/// 一个已经注册成功的全局快捷键。Drop 时释放后端资源。
pub(crate) struct Hotkey {
    backend: Backend,
}

enum Backend {
    /// 持有 manager 直到 Hotkey drop；drop 时自动注销 XGrabKey。
    #[allow(dead_code)]
    X11(GlobalHotKeyManager),
    Kde,
}

impl Hotkey {
    /// 注册全局快捷键，并把 `hotkey-toggle` 接到 `InstanceView::toggle()`。
    ///
    /// 返回 None 表示所有后端都注册失败；调用方应进入 active 兜底。
    pub(crate) fn setup(view: &Rc<InstanceView>, runtime: &tokio::runtime::Handle) -> Option<Self> {
        let weak = Rc::downgrade(view);
        view.ui.on_hotkey_toggle(move || {
            if let Some(view) = weak.upgrade() {
                view.toggle();
            }
        });

        if is_kde_wayland() {
            match register(view.ui.as_weak()) {
                Ok(()) => {
                    eprintln!("全局快捷键已注册到 KGlobalAccel：Super+M");
                    spawn_signal_cleanup(runtime);
                    return Some(Self {
                        backend: Backend::Kde,
                    });
                }
                Err(err) => {
                    eprintln!("KGlobalAccel 注册失败：{err}；回退到 X11 全局热键");
                }
            }
        }

        setup_x11(&view.ui).map(|manager| Self {
            backend: Backend::X11(manager),
        })
    }
}

impl Drop for Hotkey {
    fn drop(&mut self) {
        if matches!(self.backend, Backend::Kde) {
            deactivate();
        }
    }
}

fn setup_x11(ui: &InstanceWindow) -> Option<GlobalHotKeyManager> {
    match GlobalHotKeyManager::new() {
        Ok(manager) => {
            let hotkey = HotKey::new(Some(Modifiers::SUPER), Code::KeyM);
            match manager.register(hotkey) {
                Ok(()) => {
                    install_x11_handler(ui);
                    Some(manager)
                }
                Err(err) => {
                    eprintln!("注册全局快捷键失败：{err}");
                    None
                }
            }
        }
        Err(err) => {
            eprintln!("初始化全局快捷键失败：{err}");
            None
        }
    }
}

/// `set_event_handler` 的闭包必须是 Send + Sync + 'static，不能捕获
/// Rc<InstanceView>；只捕获 Weak<InstanceWindow>，经 Slint 的
/// `upgrade_in_event_loop` 在 UI 线程执行，再触发 `hotkey-toggle`。
fn install_x11_handler(ui: &InstanceWindow) {
    let ui = ui.as_weak();
    GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
        if event.state == HotKeyState::Pressed {
            let _ = ui.upgrade_in_event_loop(|ui| ui.invoke_hotkey_toggle());
        }
    }));
}

fn action_id() -> Vec<String> {
    vec![
        COMPONENT.to_string(),
        ACTION.to_string(),
        COMPONENT_FRIENDLY.to_string(),
        ACTION_FRIENDLY.to_string(),
    ]
}

fn set_inactive(daemon: &zbus::blocking::Proxy<'_>, action_id: &[String]) {
    let _ = daemon.call::<_, _, ()>("setInactive", &(action_id.to_vec(),));
}

/// 是否处于 KDE Wayland 会话。
///
/// 只有此时才启用 KGlobalAccel；KDE X11 仍走 XGrabKey，行为不变。
fn is_kde_wayland() -> bool {
    let wayland = match std::env::var("XDG_SESSION_TYPE") {
        Ok(session) => session.eq_ignore_ascii_case("wayland"),
        Err(_) => std::env::var_os("WAYLAND_DISPLAY").is_some(),
    };
    let kde = std::env::var("XDG_CURRENT_DESKTOP")
        .map(|desktops| desktops.split(':').any(|d| d.eq_ignore_ascii_case("KDE")))
        .unwrap_or(false);
    wayland && kde
}

/// 把 Super+M 注册到 org.kde.kglobalaccel，并在后台监听
/// globalShortcutPressed。收到按下信号后触发 Slint 的 hotkey-toggle。
///
/// 返回 Err 时调用方应回退到 X11 后端。
fn register(ui: slint::Weak<InstanceWindow>) -> Result<(), String> {
    DEACTIVATED.store(false, Ordering::SeqCst);

    let conn = zbus::blocking::Connection::session()
        .map_err(|err| format!("连接会话 D-Bus 失败：{err}"))?;
    let daemon = zbus::blocking::Proxy::new(
        &conn,
        "org.kde.kglobalaccel",
        "/kglobalaccel",
        "org.kde.KGlobalAccel",
    )
    .map_err(|err| format!("创建 KGlobalAccel 代理失败：{err}"))?;

    let action_id = action_id();

    daemon
        .call::<_, _, ()>("doRegister", &(action_id.clone(),))
        .map_err(|err| format!("KGlobalAccel doRegister 失败：{err}"))?;

    let assigned: Vec<i32> = daemon
        .call(
            "setShortcut",
            &(action_id.clone(), vec![SUPER_M], SET_PRESENT),
        )
        .map_err(|err| format!("KGlobalAccel setShortcut 失败：{err}"))?;

    if assigned.is_empty() {
        let _ = daemon.call::<_, _, ()>("unRegister", &(action_id.clone(),));
        return Err("KGlobalAccel 未分配快捷键（可能被其它组件占用）".to_string());
    }
    if !assigned.contains(&SUPER_M) {
        eprintln!("KGlobalAccel 使用已保存的快捷键：{assigned:?}");
    }

    let component_path: zbus::zvariant::OwnedObjectPath =
        match daemon.call("getComponent", &(COMPONENT,)) {
            Ok(path) => path,
            Err(err) => {
                set_inactive(&daemon, &action_id);
                return Err(format!("KGlobalAccel getComponent 失败：{err}"));
            }
        };

    let component = match zbus::blocking::Proxy::new_owned(
        conn.clone(),
        "org.kde.kglobalaccel",
        component_path,
        "org.kde.kglobalaccel.Component",
    ) {
        Ok(proxy) => proxy,
        Err(err) => {
            set_inactive(&daemon, &action_id);
            return Err(format!("创建 KGlobalAccel Component 代理失败：{err}"));
        }
    };

    let spawn_result = std::thread::Builder::new()
        .name("kglobalaccel".to_string())
        .spawn(move || {
            let signals = match component.receive_signal("globalShortcutPressed") {
                Ok(signals) => signals,
                Err(err) => {
                    eprintln!("监听 KGlobalAccel 信号失败：{err}");
                    return;
                }
            };

            for msg in signals {
                let body = msg.body();
                let Ok((component_unique, action_unique, _timestamp)) =
                    body.deserialize::<(String, String, i64)>()
                else {
                    continue;
                };
                if component_unique != COMPONENT || action_unique != ACTION {
                    continue;
                }

                #[cfg(debug_assertions)]
                eprintln!("KGlobalAccel: 收到 {ACTION}");

                let ui = ui.clone();
                let _ = slint::invoke_from_event_loop(move || {
                    if let Some(ui) = ui.upgrade() {
                        ui.invoke_hotkey_toggle();
                    }
                });
            }

            eprintln!("KGlobalAccel 信号流已结束");
        });

    match spawn_result {
        Ok(_) => {
            // daemon 代理可以释放；component 持有自己的连接克隆。
            drop(daemon);
            Ok(())
        }
        Err(err) => {
            set_inactive(&daemon, &action_id);
            Err(format!("启动 KGlobalAccel 监听线程失败：{err}"))
        }
    }
}

/// 释放 KWin 对 Super+M 的抓取。
///
/// KGlobalAccel 的 action 是 daemon 侧的，应用退出不会自动失活；
/// 不调用 setInactive 的话，Super+M 会一直被吞掉。快捷键配置本身
/// 保留在 kglobalshortcutsrc，下次启动 setShortcut 时再激活。
fn deactivate() {
    if DEACTIVATED.swap(true, Ordering::SeqCst) {
        return;
    }
    let action_id = action_id();
    let Ok(conn) = zbus::blocking::Connection::session() else {
        return;
    };
    let Ok(daemon) = zbus::blocking::Proxy::new(
        &conn,
        "org.kde.kglobalaccel",
        "/kglobalaccel",
        "org.kde.KGlobalAccel",
    ) else {
        return;
    };
    let _ = daemon.call::<_, _, ()>("setInactive", &(action_id,));
}

/// 监听 SIGINT/SIGTERM/SIGHUP，先释放 KGlobalAccel，再让 Slint 退出。
///
/// 没有这一步时，Ctrl+C 或注销会把 Super+M 留在 KWin 的抓取状态里：
/// 应用已经不在了，但按键仍被吞掉，直到下次启动重新注册或手动清理。
fn spawn_signal_cleanup(runtime: &tokio::runtime::Handle) {
    #[cfg(unix)]
    runtime.spawn(async {
        use std::time::Duration;
        use tokio::signal::unix::{SignalKind, signal};

        let mut sigint = signal(SignalKind::interrupt()).ok();
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let mut sighup = signal(SignalKind::hangup()).ok();

        tokio::select! {
            _ = async {
                if let Some(sig) = &mut sigint {
                    let _ = sig.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
            _ = async {
                if let Some(sig) = &mut sigterm {
                    let _ = sig.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
            _ = async {
                if let Some(sig) = &mut sighup {
                    let _ = sig.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }

        eprintln!("收到退出信号，释放 KGlobalAccel 快捷键");
        deactivate();

        let _ = slint::invoke_from_event_loop(|| {
            let _ = slint::quit_event_loop();
        });

        // 事件循环没有及时退出时兜底；deactivate 已经完成。
        tokio::time::sleep(Duration::from_secs(1)).await;
        std::process::exit(0);
    });

    #[cfg(not(unix))]
    let _ = runtime;
}
