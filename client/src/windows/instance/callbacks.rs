//! Slint 回调接线，以及错误提示的显示与自动消失。

use std::rc::Rc;
use std::time::Duration;

use slint::{ComponentHandle, SharedString, TimerMode};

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
}
