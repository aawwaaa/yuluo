//! 输入框里的文件上传：进度、取消、失败恢复与占位附件替换。
//!
//! 上传任务在 tokio 线程执行；所有 UI 更新都通过 `InstanceEvent` 回到主线程。

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use slint::{Image, Model, SharedString};

use crate::ComposerUpload;
use crate::client::http::http_base_from_url;
use crate::client::resource::{self, UploadError};

use super::composer::{AttachmentKind, ComposerAnchor};
use super::{InstanceEvent, InstanceView};

/// 过大的图片不做内联缩略图，避免在 UI 线程解码过久；正文仍按资源地址加载。
const MAX_PREVIEW_BYTES: usize = 16 * 1024 * 1024;

pub(super) struct UploadEntry {
    pub id: i32,
    pub item_id: i32,
    pub name: String,
    pub cancel: Arc<AtomicBool>,
}

impl InstanceView {
    /// 开始上传一个本地文件，并在输入框里先插入一个上传中的附件占位。
    ///
    /// 返回给下一条插入使用的光标位置（紧跟在本附件之后）。
    pub(super) fn start_upload(&self, path: PathBuf, anchor: ComposerAnchor) -> ComposerAnchor {
        let name = match path.file_name() {
            Some(name) => name.to_string_lossy().to_string(),
            None => {
                self.show_error(format!("无法读取文件名：{}", path.display()));
                return anchor;
            }
        };
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) {
            self.show_error(format!("不支持的文件名：{name}"));
            return anchor;
        }

        match std::fs::metadata(&path) {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => {
                self.show_error(format!("不是文件：{}", path.display()));
                return anchor;
            }
            Err(err) => {
                self.show_error(format!("无法读取 {}：{err}", path.display()));
                return anchor;
            }
        }

        let Some(base) = http_base_from_url(&self.config.connection.url) else {
            self.show_error("连接地址无法解析为 HTTP，无法上传文件".to_string());
            return anchor;
        };
        if !base.starts_with("http://") {
            self.show_error("当前连接不是明文 HTTP，无法上传文件".to_string());
            return anchor;
        }

        let upload_id = self.next_upload_id.get();
        self.next_upload_id.set(upload_id.saturating_add(1));
        let kind = AttachmentKind::from_name(&name);

        let inserted =
            self.composer
                .borrow_mut()
                .insert_attachment(anchor, kind, name.clone(), upload_id);
        let item_id = inserted.item_id;
        let focus_after = inserted.focus_after;

        let cancel = Arc::new(AtomicBool::new(false));
        self.uploads.borrow_mut().push(UploadEntry {
            id: upload_id,
            item_id,
            name: name.clone(),
            cancel: cancel.clone(),
        });
        self.upload_model.push(ComposerUpload {
            id: upload_id,
            name: SharedString::from(name.as_str()),
            progress: 0.0,
        });
        self.rebuild_composer_model();
        self.update_composer_empty();
        self.focus_composer_at(focus_after);

        let tx = self.events_tx.clone();
        let name_for_task = name.clone();
        let cancel_for_task = cancel.clone();
        let kind_is_image = kind == AttachmentKind::Image;
        self.runtime.spawn(async move {
            let read = tokio::task::spawn_blocking(move || std::fs::read(&path)).await;
            let bytes = match read {
                Ok(Ok(bytes)) => bytes,
                Ok(Err(err)) => {
                    let _ = tx.send(InstanceEvent::UploadFinished {
                        upload_id,
                        result: Err(UploadError::Failed(format!("读取文件失败：{err}"))),
                    });
                    return;
                }
                Err(err) => {
                    let _ = tx.send(InstanceEvent::UploadFinished {
                        upload_id,
                        result: Err(UploadError::Failed(format!("读取文件任务失败：{err}"))),
                    });
                    return;
                }
            };

            if cancel_for_task.load(Ordering::Relaxed) {
                let _ = tx.send(InstanceEvent::UploadFinished {
                    upload_id,
                    result: Err(UploadError::Cancelled),
                });
                return;
            }

            if kind_is_image && bytes.len() <= MAX_PREVIEW_BYTES {
                let _ = tx.send(InstanceEvent::UploadPreview {
                    upload_id,
                    bytes: bytes.clone(),
                    format: resource::image_format(&name_for_task),
                });
            }

            let progress_tx = tx.clone();
            let progress = move |sent: u64, total: u64| {
                let progress = if total == 0 {
                    1.0
                } else {
                    (sent as f32 / total as f32).clamp(0.0, 1.0)
                };
                let _ = progress_tx.send(InstanceEvent::UploadProgress {
                    upload_id,
                    progress,
                });
            };
            let mime = resource::mime_for_name(&name_for_task);
            let result = resource::upload_resource(
                &base,
                &name_for_task,
                mime,
                &bytes,
                progress,
                &cancel_for_task,
            )
            .await;
            let _ = tx.send(InstanceEvent::UploadFinished { upload_id, result });
        });

        focus_after
    }

    pub(super) fn has_uploads(&self) -> bool {
        !self.uploads.borrow().is_empty()
    }

    pub(super) fn handle_upload_progress(&self, upload_id: i32, progress: f32) {
        let name = {
            let uploads = self.uploads.borrow();
            let Some(entry) = uploads.iter().find(|entry| entry.id == upload_id) else {
                return;
            };
            entry.name.clone()
        };
        let Some(position) = self
            .uploads
            .borrow()
            .iter()
            .position(|entry| entry.id == upload_id)
        else {
            return;
        };
        self.upload_model.set_row_data(
            position,
            ComposerUpload {
                id: upload_id,
                name: SharedString::from(name.as_str()),
                progress: progress.clamp(0.0, 1.0),
            },
        );
    }

    pub(super) fn handle_upload_preview(&self, upload_id: i32, bytes: &[u8], format: Option<&str>) {
        let exists = self
            .uploads
            .borrow()
            .iter()
            .any(|entry| entry.id == upload_id);
        if !exists {
            return;
        }
        let Ok(picture) = Image::load_from_data(bytes, format) else {
            return;
        };
        let item_id = self
            .composer
            .borrow_mut()
            .set_upload_picture(upload_id, picture);
        if let Some(item_id) = item_id {
            self.update_composer_item_row(item_id);
        }
    }

    pub(super) fn handle_upload_finished(
        &self,
        upload_id: i32,
        result: Result<String, UploadError>,
    ) {
        let Some(position) = self
            .uploads
            .borrow()
            .iter()
            .position(|entry| entry.id == upload_id)
        else {
            return;
        };
        let entry = self.uploads.borrow_mut().remove(position);
        self.upload_model.remove(position);

        match result {
            Ok(resource_path) => {
                let item_id = self
                    .composer
                    .borrow_mut()
                    .finish_upload(upload_id, resource_path);
                if let Some(item_id) = item_id {
                    self.update_composer_item_row(item_id);
                }
                self.update_composer_empty();
            }
            Err(UploadError::Cancelled) => {
                let focus = self.current_composer_focus();
                let update = self
                    .composer
                    .borrow_mut()
                    .remove_attachment(entry.item_id, focus);
                if update.structural {
                    self.apply_composer_update(update);
                }
            }
            Err(UploadError::Failed(message)) => {
                let focus = self.current_composer_focus();
                let update = self
                    .composer
                    .borrow_mut()
                    .remove_attachment(entry.item_id, focus);
                if update.structural {
                    self.apply_composer_update(update);
                }
                self.show_error(format!("{}：{message}", entry.name));
            }
        }
    }

    /// 用户点进度条上的取消：立即移除占位与进度行，后台任务自行中止。
    pub(super) fn cancel_upload_now(&self, upload_id: i32) {
        let Some(position) = self
            .uploads
            .borrow()
            .iter()
            .position(|entry| entry.id == upload_id)
        else {
            return;
        };
        let entry = self.uploads.borrow_mut().remove(position);
        entry.cancel.store(true, Ordering::Relaxed);
        self.upload_model.remove(position);

        let focus = self.current_composer_focus();
        let update = self
            .composer
            .borrow_mut()
            .remove_attachment(entry.item_id, focus);
        if update.structural {
            self.apply_composer_update(update);
        }
    }
}
