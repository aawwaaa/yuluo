//! Slint 回调接线，以及错误提示的显示与自动消失。

use std::rc::Rc;
use std::time::Duration;

use slint::{ComponentHandle, SharedString, TimerMode};

use crate::client::content::http_base_from_url;
use crate::client::resource;

use super::{InstanceView, pet};

impl InstanceView {
    pub(super) fn register_callbacks(self: &Rc<Self>) {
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
        self.ui.on_open_res(move |url| {
            if let Some(view) = w.upgrade() {
                view.open_res(url.as_str());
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

        let w = weak.clone();
        self.ui.on_scroll_position(move |at_bottom| {
            if let Some(view) = w.upgrade() {
                view.stick_to_bottom.set(at_bottom);
            }
        });

        let w = weak.clone();
        self.ui.on_composer_item_edited(move |id, text| {
            if let Some(view) = w.upgrade() {
                view.on_composer_item_edited(id, text);
            }
        });

        let w = weak.clone();
        self.ui.on_composer_item_focus(move |id, focused| {
            if let Some(view) = w.upgrade() {
                view.on_composer_item_focus(id, focused);
            }
        });

        let w = weak.clone();
        self.ui.on_composer_boundary_backspace(move |id, offset| {
            if let Some(view) = w.upgrade() {
                view.composer_boundary_backspace(id, offset)
            } else {
                false
            }
        });

        let w = weak.clone();
        self.ui.on_composer_boundary_delete(move |id, offset| {
            if let Some(view) = w.upgrade() {
                view.composer_boundary_delete(id, offset)
            } else {
                false
            }
        });

        let w = weak.clone();
        self.ui.on_composer_boundary_left(move |id, offset| {
            if let Some(view) = w.upgrade() {
                view.composer_boundary_left(id, offset)
            } else {
                false
            }
        });

        let w = weak.clone();
        self.ui.on_composer_boundary_right(move |id, offset| {
            if let Some(view) = w.upgrade() {
                view.composer_boundary_right(id, offset)
            } else {
                false
            }
        });

        let w = weak.clone();
        self.ui.on_composer_remove_item(move |id| {
            if let Some(view) = w.upgrade() {
                view.composer_remove_item(id);
            }
        });

        let w = weak.clone();
        self.ui.on_composer_cancel_upload(move |id| {
            if let Some(view) = w.upgrade() {
                view.composer_cancel_upload(id);
            }
        });

        let w = weak.clone();
        self.ui
            .on_composer_item_geometry(move |id, x, y, width, height| {
                if let Some(view) = w.upgrade() {
                    view.on_composer_item_geometry(id, x, y, width, height);
                }
            });

        let w = weak.clone();
        self.ui.on_composer_pick_files(move || {
            if let Some(view) = w.upgrade() {
                view.composer_pick_files();
            }
        });

        let w = weak.clone();
        self.ui.on_composer_capture(move || {
            if let Some(view) = w.upgrade() {
                view.on_composer_capture();
            }
        });

        let w = weak;
        self.ui.on_composer_fullscreen_capture(move || {
            if let Some(view) = w.upgrade() {
                view.on_composer_fullscreen_capture();
            }
        });
    }

    pub(super) fn show_error(&self, message: String) {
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

    fn open_res(&self, res: &str) {
        if res.is_empty() {
            return;
        }
        let url = match http_base_from_url(&self.config.connection.url) {
            Some(base) => resource::resource_url(&base, res),
            None => res.to_string(),
        };
        if let Err(err) = open_in_browser(&url) {
            eprintln!("用浏览器打开外部资源失败（{url}）：{err}");
        }
    }
}

fn browser_command(url: &str) -> std::process::Command {
    if cfg!(target_os = "macos") {
        let mut command = std::process::Command::new("open");
        command.arg(url);
        command
    } else if cfg!(target_os = "windows") {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "start", "", url]);
        command
    } else {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    }
}

fn open_in_browser(url: &str) -> std::io::Result<()> {
    let mut child = browser_command(url).spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
