// Avoid an extra console window on Windows release builds; ignored on Linux.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod client;
mod config;
mod icon;
mod tray;
mod utils;
mod windows;

slint::include_modules!();

use app::App;
use config::{Config, WindowState};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut event_loop_builder = slint::winit_030::winit::event_loop::EventLoop::<
        slint::winit_030::SlintEvent,
    >::with_user_event();
    #[cfg(target_os = "linux")]
    {
        use slint::winit_030::winit::platform::x11::EventLoopBuilderExtX11;
        event_loop_builder.with_x11();
    }

    slint::BackendSelector::new()
        .backend_name("winit".into())
        .with_winit_event_loop_builder(event_loop_builder)
        .select()?;

    let config = Config::load();
    let state = WindowState::load();

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let client = client::spawn(runtime.handle(), config.connection.url.clone());

    let app = App::new(config, state, client, runtime.handle().clone())?;
    app.start()?;

    // 可见的托盘会撑住事件循环；关掉最后一个窗口不会退出进程
    // （退出走托盘菜单的“退出”）。
    slint::run_event_loop()?;
    app.shutdown();

    Ok(())
}
