//! 配置窗口的 Slint 回调接线。

use std::rc::Rc;

use super::ConfigView;

impl ConfigView {
    pub(super) fn register_callbacks(self: &Rc<Self>) {
        let weak = self.self_weak.borrow().clone();
        self.ui.on_select_group(move |index| {
            if let Some(view) = weak.upgrade() {
                view.select_group(index.max(0) as usize);
            }
        });

        let weak = self.self_weak.borrow().clone();
        self.ui.on_edit_field(move |index, text| {
            if let Some(view) = weak.upgrade() {
                view.edit_field(index.max(0) as usize, text.to_string());
            }
        });

        let weak = self.self_weak.borrow().clone();
        self.ui.on_toggle_field(move |index, checked| {
            if let Some(view) = weak.upgrade() {
                view.toggle_field(index.max(0) as usize, checked);
            }
        });

        let weak = self.self_weak.borrow().clone();
        self.ui.on_save(move || {
            if let Some(view) = weak.upgrade() {
                view.save();
            }
        });

        let weak = self.self_weak.borrow().clone();
        self.ui.on_reload(move || {
            if let Some(view) = weak.upgrade() {
                view.reload();
            }
        });

        let weak = self.self_weak.borrow().clone();
        self.ui.on_reset_defaults(move || {
            if let Some(view) = weak.upgrade() {
                view.reset_defaults();
            }
        });
    }
}
