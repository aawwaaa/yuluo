//! 从外部拖入文件：悬停定位、展示虚线落点，落点后排队上传。

use std::path::PathBuf;
use std::time::{Duration, Instant};

use slint::ComponentHandle;

use super::InstanceView;
use super::composer::{ComposerAnchor, DropCaret};

pub(super) struct DropState {
    pub hover_active: bool,
    /// 下一条拖入文件应插入的位置；连续 drop 多个文件时依次递增。
    pub anchor: Option<ComposerAnchor>,
    pub caret: Option<DropCaret>,
    pub reset_at: Option<Instant>,
}

impl Default for DropState {
    fn default() -> Self {
        Self {
            hover_active: false,
            anchor: None,
            caret: None,
            reset_at: None,
        }
    }
}

impl InstanceView {
    pub(super) fn composer_hover_file(&self) {
        {
            let mut drag = self.drag.borrow_mut();
            drag.hover_active = true;
            drag.anchor = None;
            drag.reset_at = None;
        }
        self.update_composer_drop_from_pointer();
    }

    pub(super) fn composer_hover_cancelled(&self) {
        if !self.pending_drops.borrow().is_empty() {
            return;
        }
        {
            let mut drag = self.drag.borrow_mut();
            drag.hover_active = false;
            drag.anchor = None;
            drag.caret = None;
            drag.reset_at = None;
        }
        self.hide_composer_drop_caret();
    }

    pub(super) fn composer_drop_file(&self, path: PathBuf) {
        // 同一批 drop 只会由第一个事件重新取落点；后续文件沿用递增后的插入位置。
        let first = self.drag.borrow().reset_at.is_none();
        if first {
            self.drag.borrow_mut().hover_active = false;
            self.update_composer_drop_from_pointer();
        }
        {
            let mut drag = self.drag.borrow_mut();
            drag.hover_active = false;
            drag.reset_at = Some(Instant::now() + Duration::from_millis(300));
        }
        self.hide_composer_drop_caret();
        self.pending_drops.borrow_mut().push(path);
    }

    fn update_composer_drop_from_pointer(&self) {
        let Some((x, y)) = self.pointer_in_window() else {
            return;
        };
        let Some((anchor, caret)) = self.composer.borrow().anchor_for_point(x, y) else {
            return;
        };
        {
            let mut drag = self.drag.borrow_mut();
            drag.anchor = Some(anchor);
            drag.caret = Some(caret);
        }
        self.show_composer_drop_caret(&caret);
    }

    fn pointer_in_window(&self) -> Option<(f32, f32)> {
        if let Some(x11) = &self.x11
            && let Some(window_id) = super::pet::window_id(self.ui.window())
            && let Some((x, y)) = x11.pointer_in_window(window_id)
        {
            let scale = self.ui.window().scale_factor().max(0.01);
            return Some((x as f32 / scale, y as f32 / scale));
        }
        Some(self.last_cursor.get())
    }

    fn show_composer_drop_caret(&self, caret: &DropCaret) {
        self.ui.set_drop_caret_active(true);
        self.ui.set_drop_caret_x(caret.x);
        self.ui.set_drop_caret_y(caret.y);
        self.ui.set_drop_caret_height(caret.height);
    }

    fn hide_composer_drop_caret(&self) {
        self.ui.set_drop_caret_active(false);
    }

    /// 每帧处理拖拽悬停与已落点的文件。
    pub(super) fn pump_composer_drop(&self) {
        if self.drag.borrow().hover_active {
            self.update_composer_drop_from_pointer();
        }

        let pending = std::mem::take(&mut *self.pending_drops.borrow_mut());
        if !pending.is_empty() {
            let mut anchor = self
                .drag
                .borrow()
                .anchor
                .or_else(|| Some(self.current_composer_anchor()));
            for path in pending {
                let Some(current) = anchor.take() else {
                    break;
                };
                anchor = Some(self.start_upload(path, current));
            }
            let mut drag = self.drag.borrow_mut();
            drag.anchor = anchor;
        }

        let now = Instant::now();
        let mut drag = self.drag.borrow_mut();
        if let Some(reset_at) = drag.reset_at
            && now >= reset_at
        {
            drag.anchor = None;
            drag.caret = None;
            drag.reset_at = None;
        }
    }
}
