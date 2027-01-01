//! 后端事件通道：连接状态、实例数据与消息的渲染，以及用户发送。

use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::TryRecvError;
use std::time::Duration;

use slint::{Model, SharedString, Timer, TimerMode};

use crate::InstanceRole;
use crate::client::content::ResolvedMessage;
use crate::client::protocol::InstanceData;

use super::composer::ComposerAnchor;
use super::{InstanceEvent, InstanceView, model};

impl InstanceView {
    pub(super) fn start_pump_timer(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        self.pump_timer
            .start(TimerMode::Repeated, Duration::from_millis(33), move || {
                if let Some(view) = weak.upgrade() {
                    view.pump();
                }
            });
    }

    fn pump(&self) {
        let events = self.events.borrow();
        loop {
            match events.try_recv() {
                Ok(event) => self.handle_instance_event(event),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => break,
            }
        }
        drop(events);

        self.expire_lines();
        self.pump_composer_drop();

        let scroll_retries = self.scroll_retries.get();
        if scroll_retries > 0 {
            self.ui.invoke_scroll_to_bottom();
            self.scroll_retries.set(scroll_retries - 1);
        }

        if self.attr_retries.get() > 0 {
            self.attr_retries.set(self.attr_retries.get() - 1);
            self.apply_hit_test();
        }
    }

    fn handle_instance_event(&self, event: InstanceEvent) {
        match event {
            InstanceEvent::Connected => eprintln!("已连接实例服务"),
            InstanceEvent::Disconnected(reason) => eprintln!("实例服务断开：{reason}"),
            InstanceEvent::Data(data) => self.apply_data(data),
            InstanceEvent::Message(message) => self.append_message(&message),
            InstanceEvent::SendError(message) => {
                let composer_empty = self.composer.borrow().is_empty();
                if composer_empty && let Some(snapshot) = self.last_sent.borrow().clone() {
                    self.restore_composer(snapshot);
                }
                self.show_error(format!("发送失败：{message}"));
            }
            InstanceEvent::FilesPicked { paths, anchor } => {
                self.insert_picked_files(paths, anchor);
            }
            InstanceEvent::FilePickerFailed(message) => {
                self.show_error(format!("选择文件失败：{message}"));
            }
            InstanceEvent::CaptureFailed(message) => {
                self.show_error(format!("截图失败：{message}"));
            }
            InstanceEvent::UploadPreview {
                upload_id,
                bytes,
                format,
            } => {
                self.handle_upload_preview(upload_id, &bytes, format.as_deref());
            }
            InstanceEvent::UploadProgress {
                upload_id,
                progress,
            } => {
                self.handle_upload_progress(upload_id, progress);
            }
            InstanceEvent::UploadFinished { upload_id, result } => {
                self.handle_upload_finished(upload_id, result);
            }
        }
    }

    fn insert_picked_files(&self, paths: Vec<PathBuf>, anchor: ComposerAnchor) {
        let mut anchor = anchor;
        for path in paths {
            anchor = self.start_upload(path, anchor);
        }
    }

    fn apply_data(&self, data: InstanceData) {
        self.ui.set_running(data.state != "idle");
        match &data.status_data {
            Some(status) => {
                self.ui
                    .set_status_type(SharedString::from(status.kind.clone()));
                self.ui
                    .set_status_message(SharedString::from(status.message.clone()));
            }
            None => {
                self.ui.set_status_type(SharedString::from(""));
                self.ui.set_status_message(SharedString::from(""));
            }
        }
        *self.data.borrow_mut() = data;
    }

    fn append_message(&self, message: &ResolvedMessage) {
        if message.parts.is_empty() {
            return;
        }
        let role = model::role_for(&message.role);
        let show_role = if role == InstanceRole::Info {
            false
        } else if self.lines.row_count() == 0 {
            true
        } else {
            self.lines
                .row_data(self.lines.row_count() - 1)
                .map(|line| line.role != role)
                .unwrap_or(true)
        };

        self.lines
            .push(model::make_line(message, show_role, self.new_deadline()));
        while self.lines.row_count() > self.config.pet.max_lines {
            self.lines.remove(0);
        }
        self.fix_show_role(0);
        if self.stick_to_bottom.get() {
            // 图片内容的高度可能在首帧渲染后才确定，多等一会儿再贴底。
            self.scroll_retries.set(20);
        }
        if self.active.get() {
            self.note_activity();
        }
    }

    pub(super) fn on_send(self: &Rc<Self>) {
        if self.has_uploads() {
            return;
        }
        let Some(content) = self.composer.borrow().build_content() else {
            return;
        };
        let focus = self.current_composer_focus();
        let snapshot = self.composer.borrow().snapshot(focus);
        *self.last_sent.borrow_mut() = Some(snapshot);

        let args = match serde_json::to_value(&content) {
            Ok(value) => vec![value],
            Err(err) => {
                self.show_error(format!("构造消息失败：{err}"));
                return;
            }
        };
        let future = self.bus.invoke("message", args);
        let tx = self.events_tx.clone();
        self.runtime.spawn(async move {
            if let Err(message) = future.await {
                let _ = tx.send(InstanceEvent::SendError(message));
            }
        });

        // 先清空状态；模型更新延后到当前 TextInput 回调之外，避免替换正在执行的条目子树。
        self.composer.borrow_mut().clear();
        self.update_composer_empty();
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade() {
                view.rebuild_composer_model();
                let anchor = view.composer.borrow().first_text_anchor();
                view.focus_composer_at(anchor);
            }
        });

        self.stick_to_bottom.set(true);
        self.scroll_retries.set(3);
        self.note_activity();
    }
}
