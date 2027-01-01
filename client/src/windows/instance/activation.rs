//! passive/active 状态机：点击穿透、焦点交接与自动收起。

use std::time::Duration;

use slint::{ComponentHandle, TimerMode};

use super::{InstanceView, pet};

impl InstanceView {
    pub(super) fn note_activity(&self) {
        if self.active.get() {
            self.arm_auto_passive();
        }
    }

    fn arm_auto_passive(&self) {
        // 输入框有焦点时不得自动收起；焦点失去时 on_composer_item_focus 会重新计时。
        if self.composer_focused.get() {
            self.auto_passive_timer.stop();
            return;
        }
        let secs = self.config.pet.auto_passive_secs;
        if !self.pet_shell || secs == 0 || self.hotkey.borrow().is_none() || !self.active.get() {
            return;
        }
        let weak = self.self_weak.borrow().clone();
        self.auto_passive_timer.stop();
        self.auto_passive_timer.start(
            TimerMode::SingleShot,
            Duration::from_secs(secs),
            move || {
                if let Some(view) = weak.upgrade() {
                    if !view.composer_focused.get() {
                        view.passivate();
                    }
                }
            },
        );
    }

    /// 全局快捷键的入口：显示窗口并切换 passive/active。
    pub(super) fn toggle(&self) {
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
            self.ui.invoke_scroll_to_bottom();
        }
    }

    pub(super) fn activate(&self) {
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

    pub(super) fn passivate(&self) {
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

    pub(super) fn request_passive(&self) {
        if self.pet_shell && self.active.get() && self.hotkey.borrow().is_some() {
            self.passivate();
        }
    }

    fn focus_input(&self) {
        self.ui.invoke_focus_input();
    }

    pub(super) fn apply_hit_test(&self) {
        let hit_test = !self.pet_shell || !self.config.pet.click_through || self.active.get();
        if pet::set_hit_test(self.ui.window(), hit_test) {
            self.attr_retries.set(0);
        } else {
            self.attr_retries.set(30);
        }
    }
}
