use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use slint::winit_030::{WinitWindowAccessor, winit};

use super::placement::Rect;

pub fn with_window<R>(
    window: &slint::Window,
    callback: impl FnOnce(&winit::window::Window) -> R,
) -> Option<R> {
    window.with_winit_window(callback)
}

pub fn set_hit_test(window: &slint::Window, enabled: bool) -> bool {
    with_window(window, |native| native.set_cursor_hittest(enabled).is_ok()).unwrap_or(false)
}

pub fn focus(window: &slint::Window) -> bool {
    with_window(window, |native| native.focus_window()).is_some()
}

pub fn drag(window: &slint::Window) {
    if let Some(Err(err)) = with_window(window, |native| native.drag_window()) {
        eprintln!("拖动窗口失败：{err}");
    }
}

pub fn window_id(window: &slint::Window) -> Option<u32> {
    with_window(window, |native| {
        let handle = native.window_handle().ok()?;
        match handle.as_raw() {
            RawWindowHandle::Xlib(handle) => Some(handle.window as u32),
            RawWindowHandle::Xcb(handle) => Some(handle.window.get()),
            _ => None,
        }
    })
    .flatten()
}

/// 没有 x11rb 时的兜底：取当前显示器矩形（不扣除面板）。
pub fn fallback_workarea(window: &slint::Window) -> Option<Rect> {
    with_window(window, |native| {
        let monitor = native
            .current_monitor()
            .or_else(|| native.available_monitors().next())?;
        let scale = monitor.scale_factor() as f32;
        let position = monitor.position();
        let size = monitor.size();
        let scale = if scale > 0.01 { scale } else { 1.0 };
        Some(Rect {
            x: position.x as f32 / scale,
            y: position.y as f32 / scale,
            width: size.width as f32 / scale,
            height: size.height as f32 / scale,
        })
    })
    .flatten()
}
