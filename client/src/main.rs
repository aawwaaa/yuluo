// Avoid an extra console window on Windows release builds; ignored on Linux.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod client;
mod config;
mod windows;

slint::include_modules!();

use config::{Config, WindowState};
use windows::InstanceView;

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

    let (ui_tx, ui_rx) = std::sync::mpsc::channel();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let client = client::spawn(runtime.handle(), config.connection.url.clone(), ui_tx);

    let view = InstanceView::new(config, state, client, ui_rx)?;
    view.start();
    view.run()?;
    view.save_now();

    Ok(())
}
