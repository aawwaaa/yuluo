//! 输入框（Composer）的状态与操作。
//!
//! Slint 侧只负责渲染与文本编辑；这里保存真实的片段列表（文本 / 图片 / 文件），
//! 负责在光标位置插入附件、合并相邻文本、构造将要发送的 ContentObject，
//! 并把这些状态同步到 Slint 的模型。

use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

use slint::{Image, Model, SharedString, Timer};

use crate::client::protocol::ContentObject;
use crate::client::resource;
use crate::utils::{capture, file_picker};
use crate::{ComposerItem, ComposerItemKind};

use super::{InstanceEvent, InstanceView};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ComposerAnchor {
    pub item: i32,
    pub offset: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AttachmentKind {
    Image,
    File,
}

impl AttachmentKind {
    pub(super) fn from_name(name: &str) -> Self {
        if resource::is_image_name(name) {
            Self::Image
        } else {
            Self::File
        }
    }

    fn item_kind(self) -> ComposerItemKind {
        match self {
            Self::Image => ComposerItemKind::Image,
            Self::File => ComposerItemKind::File,
        }
    }
}

#[derive(Clone)]
pub(super) struct ComposerAttachment {
    pub id: i32,
    pub kind: AttachmentKind,
    pub name: String,
    /// 上传完成后的资源 id；上传中为 None。
    pub resource: Option<String>,
    pub upload_id: i32,
    pub uploading: bool,
    pub picture: Option<Image>,
}

#[derive(Clone)]
pub(super) enum ComposerSegment {
    Text { id: i32, text: String },
    Attachment(ComposerAttachment),
}

#[derive(Clone)]
pub(super) struct ComposerSnapshot {
    pub segments: Vec<ComposerSegment>,
    pub focus: Option<ComposerAnchor>,
}

#[derive(Clone, Copy)]
struct Geometry {
    x: f32,
    y: f32,
    width: f32,
    height: f32,
}

#[derive(Clone, Copy)]
pub(super) struct DropCaret {
    pub x: f32,
    pub y: f32,
    pub height: f32,
}

pub(super) struct InsertedAttachment {
    pub item_id: i32,
    pub focus_after: ComposerAnchor,
}

pub(super) struct ComposerFocusUpdate {
    pub focus: Option<ComposerAnchor>,
    pub structural: bool,
}

pub(super) struct ComposerState {
    segments: Vec<ComposerSegment>,
    next_id: i32,
    geometry: HashMap<i32, Geometry>,
}

impl ComposerState {
    pub fn new() -> Self {
        let mut state = Self {
            segments: Vec::new(),
            next_id: 1,
            geometry: HashMap::new(),
        };
        let id = state.alloc_id();
        state.segments.push(ComposerSegment::Text {
            id,
            text: String::new(),
        });
        state
    }

    fn alloc_id(&mut self) -> i32 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        id
    }

    pub fn snapshot(&self, focus: Option<ComposerAnchor>) -> ComposerSnapshot {
        ComposerSnapshot {
            segments: self.segments.clone(),
            focus,
        }
    }

    pub fn restore(&mut self, snapshot: &ComposerSnapshot) {
        self.segments = snapshot.segments.clone();
        if !self
            .segments
            .iter()
            .any(|segment| matches!(segment, ComposerSegment::Text { .. }))
        {
            let id = self.alloc_id();
            self.segments.push(ComposerSegment::Text {
                id,
                text: String::new(),
            });
        }
        let max_id = self.segments.iter().map(segment_id).max().unwrap_or(0);
        self.next_id = self.next_id.max(max_id.saturating_add(1));
        self.geometry.clear();
    }

    pub fn clear(&mut self) {
        self.segments.clear();
        let id = self.alloc_id();
        self.segments.push(ComposerSegment::Text {
            id,
            text: String::new(),
        });
        self.geometry.clear();
    }

    pub fn model_items(&self) -> Vec<ComposerItem> {
        self.segments
            .iter()
            .map(|segment| match segment {
                ComposerSegment::Text { id, text } => ComposerItem {
                    id: *id,
                    kind: ComposerItemKind::Text,
                    text: SharedString::from(text.as_str()),
                    name: SharedString::from(""),
                    resource: SharedString::from(""),
                    picture: Image::default(),
                    has_image: false,
                    uploading: false,
                },
                ComposerSegment::Attachment(attachment) => ComposerItem {
                    id: attachment.id,
                    kind: attachment.kind.item_kind(),
                    text: SharedString::from(""),
                    name: SharedString::from(attachment.name.as_str()),
                    resource: SharedString::from(
                        attachment.resource.as_deref().unwrap_or_default(),
                    ),
                    picture: attachment.picture.clone().unwrap_or_default(),
                    has_image: attachment.picture.is_some(),
                    uploading: attachment.uploading,
                },
            })
            .collect()
    }

    pub fn model_item_at(&self, index: usize) -> Option<ComposerItem> {
        self.model_items().get(index).cloned()
    }

    pub fn item_index(&self, id: i32) -> Option<usize> {
        self.segments
            .iter()
            .position(|segment| segment_id(segment) == id)
    }

    pub fn is_empty(&self) -> bool {
        self.segments.iter().all(|segment| match segment {
            ComposerSegment::Text { text, .. } => text.is_empty(),
            ComposerSegment::Attachment(_) => false,
        })
    }

    pub fn first_text_anchor(&self) -> ComposerAnchor {
        self.segments
            .iter()
            .find_map(|segment| match segment {
                ComposerSegment::Text { id, .. } => Some(ComposerAnchor {
                    item: *id,
                    offset: 0,
                }),
                _ => None,
            })
            .unwrap_or(ComposerAnchor { item: 0, offset: 0 })
    }

    pub fn last_text_anchor(&self) -> ComposerAnchor {
        self.segments
            .iter()
            .rev()
            .find_map(|segment| match segment {
                ComposerSegment::Text { id, text } => Some(ComposerAnchor {
                    item: *id,
                    offset: text.len(),
                }),
                _ => None,
            })
            .unwrap_or_else(|| self.first_text_anchor())
    }

    pub fn current_focus_anchor(&self, item: i32, offset: i32) -> Option<ComposerAnchor> {
        self.clamp_anchor(ComposerAnchor {
            item,
            offset: offset.max(0) as usize,
        })
    }

    pub fn active_or_last_anchor(&self, item: i32, offset: i32) -> ComposerAnchor {
        self.current_focus_anchor(item, offset)
            .unwrap_or_else(|| self.last_text_anchor())
    }

    fn clamp_anchor(&self, anchor: ComposerAnchor) -> Option<ComposerAnchor> {
        let index = self.text_index(anchor.item)?;
        let text = self.text_at(index);
        Some(ComposerAnchor {
            item: anchor.item,
            offset: clamp_utf8(text, anchor.offset),
        })
    }

    pub fn set_text(&mut self, id: i32, text: String) {
        if let Some(index) = self.text_index(id)
            && let ComposerSegment::Text { text: slot, .. } = &mut self.segments[index]
        {
            *slot = text;
        }
    }

    pub fn text_len(&self, id: i32) -> Option<usize> {
        let index = self.text_index(id)?;
        Some(self.text_at(index).len())
    }

    pub fn can_backspace_boundary(&self, id: i32) -> bool {
        self.text_index(id).is_some_and(|index| index > 0)
    }

    pub fn can_delete_boundary(&self, id: i32) -> bool {
        self.text_index(id)
            .is_some_and(|index| index + 1 < self.segments.len())
    }

    pub fn previous_text_anchor(&self, id: i32) -> Option<ComposerAnchor> {
        let index = self.text_index(id)?;
        self.segments[..index]
            .iter()
            .rev()
            .find_map(|segment| match segment {
                ComposerSegment::Text { id, text } => Some(ComposerAnchor {
                    item: *id,
                    offset: text.len(),
                }),
                _ => None,
            })
    }

    pub fn next_text_anchor(&self, id: i32) -> Option<ComposerAnchor> {
        let index = self.text_index(id)?;
        self.segments[index + 1..]
            .iter()
            .find_map(|segment| match segment {
                ComposerSegment::Text { id, .. } => Some(ComposerAnchor {
                    item: *id,
                    offset: 0,
                }),
                _ => None,
            })
    }

    pub fn insert_attachment(
        &mut self,
        anchor: ComposerAnchor,
        kind: AttachmentKind,
        name: String,
        upload_id: i32,
    ) -> InsertedAttachment {
        let (index, offset) = match self.text_index(anchor.item) {
            Some(index) => {
                let text = self.text_at(index);
                (index, clamp_utf8(text, anchor.offset))
            }
            None => {
                let existing = self
                    .segments
                    .iter()
                    .rposition(|segment| matches!(segment, ComposerSegment::Text { .. }));
                let index = match existing {
                    Some(index) => index,
                    None => {
                        let id = self.alloc_id();
                        self.segments.push(ComposerSegment::Text {
                            id,
                            text: String::new(),
                        });
                        self.segments.len() - 1
                    }
                };
                let len = self.text_at(index).len();
                (index, len)
            }
        };

        let text = self.text_at(index).to_string();
        let offset = clamp_utf8(&text, offset);
        let left = text[..offset].to_string();
        let right = text[offset..].to_string();
        if let ComposerSegment::Text { text, .. } = &mut self.segments[index] {
            *text = left;
        }

        let attachment_id = self.alloc_id();
        let right_id = self.alloc_id();
        self.segments.insert(
            index + 1,
            ComposerSegment::Attachment(ComposerAttachment {
                id: attachment_id,
                kind,
                name,
                resource: None,
                upload_id,
                uploading: true,
                picture: None,
            }),
        );
        self.segments.insert(
            index + 2,
            ComposerSegment::Text {
                id: right_id,
                text: right,
            },
        );

        InsertedAttachment {
            item_id: attachment_id,
            focus_after: ComposerAnchor {
                item: right_id,
                offset: 0,
            },
        }
    }

    pub fn backspace_boundary(
        &mut self,
        id: i32,
        focus: Option<ComposerAnchor>,
    ) -> ComposerFocusUpdate {
        let Some(index) = self.text_index(id) else {
            return ComposerFocusUpdate {
                focus,
                structural: false,
            };
        };
        if index == 0 {
            return ComposerFocusUpdate {
                focus,
                structural: false,
            };
        }

        let (previous_is_text, previous_id) = match &self.segments[index - 1] {
            ComposerSegment::Text {
                id: previous_id, ..
            } => (true, *previous_id),
            ComposerSegment::Attachment(attachment) => (false, attachment.id),
        };
        if previous_is_text {
            let previous_len = self.merge_text_into_previous(index);
            ComposerFocusUpdate {
                focus: Some(ComposerAnchor {
                    item: previous_id,
                    offset: previous_len,
                }),
                structural: true,
            }
        } else {
            let focus = focus.or(Some(ComposerAnchor {
                item: id,
                offset: 0,
            }));
            self.remove_attachment(previous_id, focus)
        }
    }

    pub fn delete_boundary(
        &mut self,
        id: i32,
        focus: Option<ComposerAnchor>,
    ) -> ComposerFocusUpdate {
        let Some(index) = self.text_index(id) else {
            return ComposerFocusUpdate {
                focus,
                structural: false,
            };
        };
        if index + 1 >= self.segments.len() {
            return ComposerFocusUpdate {
                focus,
                structural: false,
            };
        }

        let (next_is_text, next_id) = match &self.segments[index + 1] {
            ComposerSegment::Text { id, .. } => (true, *id),
            ComposerSegment::Attachment(attachment) => (false, attachment.id),
        };
        if next_is_text {
            let current_len = self.merge_next_text_into(index);
            ComposerFocusUpdate {
                focus: Some(ComposerAnchor {
                    item: id,
                    offset: current_len,
                }),
                structural: true,
            }
        } else {
            let focus = focus.or_else(|| {
                self.text_len(id)
                    .map(|offset| ComposerAnchor { item: id, offset })
            });
            self.remove_attachment(next_id, focus)
        }
    }

    pub fn remove_attachment(
        &mut self,
        attachment_id: i32,
        focus: Option<ComposerAnchor>,
    ) -> ComposerFocusUpdate {
        let Some(index) = self.attachment_index(attachment_id) else {
            return ComposerFocusUpdate {
                focus,
                structural: false,
            };
        };
        self.remove_attachment_at(index, focus)
    }

    fn remove_attachment_at(
        &mut self,
        index: usize,
        focus: Option<ComposerAnchor>,
    ) -> ComposerFocusUpdate {
        let attachment_id = segment_id(&self.segments[index]);
        let left_id = index
            .checked_sub(1)
            .and_then(|index| match &self.segments[index] {
                ComposerSegment::Text { id, .. } => Some(*id),
                _ => None,
            });
        let right_id = self
            .segments
            .get(index + 1)
            .and_then(|segment| match segment {
                ComposerSegment::Text { id, .. } => Some(*id),
                _ => None,
            });

        self.segments.remove(index);
        self.geometry.remove(&attachment_id);

        let mut mapping = None;
        if let (Some(left_id), Some(right_id)) = (left_id, right_id) {
            // 删掉附件后，左右两段文本合并到左边那段。
            let right_text = match self.segments.get(index) {
                Some(ComposerSegment::Text { text, .. }) => text.clone(),
                _ => String::new(),
            };
            let left_len = match self.segments.get(index - 1) {
                Some(ComposerSegment::Text { text, .. }) => text.len(),
                _ => 0,
            };
            if let Some(ComposerSegment::Text { text, .. }) = self.segments.get_mut(index - 1) {
                text.push_str(&right_text);
            }
            self.segments.remove(index);
            self.geometry.remove(&right_id);
            mapping = Some((right_id, left_id, left_len));
        }

        let focus = focus.and_then(|anchor| {
            if let Some((right_id, left_id, left_len)) = mapping
                && anchor.item == right_id
            {
                return Some(ComposerAnchor {
                    item: left_id,
                    offset: left_len + anchor.offset,
                });
            }
            self.clamp_anchor(anchor)
        });

        ComposerFocusUpdate {
            focus,
            structural: true,
        }
    }

    pub fn finish_upload(&mut self, upload_id: i32, resource_path: String) -> Option<i32> {
        let index = self.segments.iter().position(
            |segment| matches!(segment, ComposerSegment::Attachment(attachment) if attachment.upload_id == upload_id),
        )?;
        if let ComposerSegment::Attachment(attachment) = &mut self.segments[index] {
            attachment.resource = Some(resource_path);
            attachment.uploading = false;
            return Some(attachment.id);
        }
        None
    }

    pub fn set_upload_picture(&mut self, upload_id: i32, picture: Image) -> Option<i32> {
        let index = self.segments.iter().position(
            |segment| matches!(segment, ComposerSegment::Attachment(attachment) if attachment.upload_id == upload_id),
        )?;
        if let ComposerSegment::Attachment(attachment) = &mut self.segments[index] {
            // 上传可能已经完成，仍然允许补上缩略图。
            attachment.picture = Some(picture);
            return Some(attachment.id);
        }
        None
    }

    pub fn build_content(&self) -> Option<ContentObject> {
        let mut items: Vec<ContentObject> = Vec::new();
        let mut text = String::new();
        let flush = |items: &mut Vec<ContentObject>, text: &mut String| {
            if !text.trim().is_empty() {
                items.push(ContentObject::Text {
                    content: std::mem::take(text),
                });
            } else {
                text.clear();
            }
        };

        for segment in &self.segments {
            match segment {
                ComposerSegment::Text { text: part, .. } => text.push_str(part),
                ComposerSegment::Attachment(attachment) => {
                    flush(&mut items, &mut text);
                    if let Some(path) = attachment.resource.as_deref() {
                        items.push(match attachment.kind {
                            AttachmentKind::Image => {
                                resource::image_content_object(&attachment.name, path)
                            }
                            AttachmentKind::File => {
                                resource::file_content_object(&attachment.name, path)
                            }
                        });
                    }
                }
            }
        }
        flush(&mut items, &mut text);

        match items.len() {
            0 => None,
            1 => items.pop(),
            _ => Some(ContentObject::Array { content: items }),
        }
    }

    pub fn set_geometry(&mut self, id: i32, x: f32, y: f32, width: f32, height: f32) {
        self.geometry.insert(
            id,
            Geometry {
                x,
                y,
                width,
                height,
            },
        );
    }

    /// 把窗口坐标映射成最接近的片段边界。
    pub fn anchor_for_point(&self, x: f32, y: f32) -> Option<(ComposerAnchor, DropCaret)> {
        let mut best: Option<(f32, usize, f32, f32, f32)> = None;
        for (index, segment) in self.segments.iter().enumerate() {
            let id = segment_id(segment);
            let Some(geometry) = self.geometry.get(&id) else {
                continue;
            };
            let center_y = geometry.y + geometry.height / 2.0;
            for (boundary, boundary_x) in [
                (index, geometry.x),
                (index + 1, geometry.x + geometry.width),
            ] {
                let dx = x - boundary_x;
                let dy = y - center_y;
                let distance = dx * dx + dy * dy;
                if best.is_none_or(|best| distance < best.0) {
                    best = Some((
                        distance,
                        boundary,
                        boundary_x,
                        geometry.y,
                        geometry.height.max(18.0),
                    ));
                }
            }
        }

        let (_, boundary, boundary_x, boundary_y, height) = best?;
        let anchor = self.anchor_for_boundary(boundary)?;
        Some((
            anchor,
            DropCaret {
                x: boundary_x,
                y: boundary_y,
                height,
            },
        ))
    }

    fn anchor_for_boundary(&self, boundary: usize) -> Option<ComposerAnchor> {
        if boundary < self.segments.len()
            && let ComposerSegment::Text { id, .. } = &self.segments[boundary]
        {
            return Some(ComposerAnchor {
                item: *id,
                offset: 0,
            });
        }
        if boundary > 0
            && let ComposerSegment::Text { id, text } = &self.segments[boundary - 1]
        {
            return Some(ComposerAnchor {
                item: *id,
                offset: text.len(),
            });
        }
        self.segments.iter().find_map(|segment| match segment {
            ComposerSegment::Text { id, text } => Some(ComposerAnchor {
                item: *id,
                offset: text.len(),
            }),
            _ => None,
        })
    }

    fn text_index(&self, id: i32) -> Option<usize> {
        self.segments
            .iter()
            .position(|segment| matches!(segment, ComposerSegment::Text { id: current, .. } if *current == id))
    }

    fn attachment_index(&self, id: i32) -> Option<usize> {
        self.segments.iter().position(
            |segment| matches!(segment, ComposerSegment::Attachment(attachment) if attachment.id == id),
        )
    }

    fn text_at(&self, index: usize) -> &str {
        match &self.segments[index] {
            ComposerSegment::Text { text, .. } => text,
            ComposerSegment::Attachment(_) => "",
        }
    }

    fn merge_text_into_previous(&mut self, index: usize) -> usize {
        let current = self.text_at(index).to_string();
        let previous_len = if index > 0 {
            self.text_at(index - 1).len()
        } else {
            0
        };
        if index > 0
            && let ComposerSegment::Text { text, .. } = &mut self.segments[index - 1]
        {
            text.push_str(&current);
        }
        self.segments.remove(index);
        previous_len
    }

    fn merge_next_text_into(&mut self, index: usize) -> usize {
        let current_len = self.text_at(index).len();
        let next = self.text_at(index + 1).to_string();
        if let ComposerSegment::Text { text, .. } = &mut self.segments[index] {
            text.push_str(&next);
        }
        self.segments.remove(index + 1);
        current_len
    }
}

fn segment_id(segment: &ComposerSegment) -> i32 {
    match segment {
        ComposerSegment::Text { id, .. } => *id,
        ComposerSegment::Attachment(attachment) => attachment.id,
    }
}

fn clamp_utf8(text: &str, offset: usize) -> usize {
    let mut offset = offset.min(text.len());
    while offset > 0 && !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

impl InstanceView {
    pub(super) fn rebuild_composer_model(&self) {
        let items = self.composer.borrow().model_items();
        self.composer_model.set_vec(items);
    }

    pub(super) fn update_composer_empty(&self) {
        self.ui
            .set_composer_empty(self.composer.borrow().is_empty());
    }

    pub(super) fn update_composer_item_row(&self, item_id: i32) {
        let row = {
            let composer = self.composer.borrow();
            composer
                .item_index(item_id)
                .and_then(|index| composer.model_item_at(index).map(|item| (index, item)))
        };
        if let Some((index, item)) = row {
            self.composer_model.set_row_data(index, item);
        }
    }

    pub(super) fn focus_composer_at(&self, anchor: ComposerAnchor) {
        self.ui
            .invoke_focus_composer(anchor.item, anchor.offset as i32);
    }

    pub(super) fn current_composer_focus(&self) -> Option<ComposerAnchor> {
        let item = self.ui.get_composer_focus_item();
        let offset = self.ui.get_composer_focus_offset();
        self.composer.borrow().current_focus_anchor(item, offset)
    }

    pub(super) fn current_composer_anchor(&self) -> ComposerAnchor {
        let item = self.ui.get_composer_focus_item();
        let offset = self.ui.get_composer_focus_offset();
        self.composer.borrow().active_or_last_anchor(item, offset)
    }

    pub(super) fn apply_composer_update(&self, update: ComposerFocusUpdate) {
        self.rebuild_composer_model();
        self.update_composer_empty();
        let anchor = update
            .focus
            .or_else(|| self.current_composer_focus())
            .unwrap_or_else(|| self.composer.borrow().last_text_anchor());
        self.focus_composer_at(anchor);
    }

    pub(super) fn restore_composer(&self, snapshot: ComposerSnapshot) {
        self.composer.borrow_mut().restore(&snapshot);
        self.rebuild_composer_model();
        self.update_composer_empty();
        let anchor = snapshot
            .focus
            .filter(|anchor| {
                self.composer
                    .borrow()
                    .current_focus_anchor(anchor.item, anchor.offset as i32)
                    .is_some()
            })
            .unwrap_or_else(|| self.composer.borrow().last_text_anchor());
        self.focus_composer_at(anchor);
    }

    pub(super) fn on_composer_item_edited(&self, id: i32, text: SharedString) {
        self.composer.borrow_mut().set_text(id, text.to_string());
        self.update_composer_empty();
    }

    pub(super) fn on_composer_item_focus(&self, id: i32, focused: bool) {
        if focused {
            self.focused_composer_item.set(Some(id));
            if !self.composer_focused.replace(true) {
                self.ui.set_composer_focused(true);
            }
            self.auto_passive_timer.stop();
        } else if self.focused_composer_item.get() == Some(id) {
            self.focused_composer_item.set(None);
            self.composer_focused.set(false);
            self.ui.set_composer_focused(false);
            self.note_activity();
        }
    }

    pub(super) fn on_composer_item_geometry(
        &self,
        id: i32,
        x: f32,
        y: f32,
        width: f32,
        height: f32,
    ) {
        self.composer
            .borrow_mut()
            .set_geometry(id, x, y, width, height);
    }

    pub(super) fn composer_boundary_backspace(self: &Rc<Self>, id: i32, offset: i32) -> bool {
        if offset != 0 || !self.composer.borrow().can_backspace_boundary(id) {
            return false;
        }
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade() {
                let focus = view.current_composer_focus();
                let update = view.composer.borrow_mut().backspace_boundary(id, focus);
                if update.structural {
                    view.apply_composer_update(update);
                }
            }
        });
        true
    }

    pub(super) fn composer_boundary_delete(self: &Rc<Self>, id: i32, offset: i32) -> bool {
        let at_end = self
            .composer
            .borrow()
            .text_len(id)
            .is_some_and(|length| offset >= 0 && offset as usize == length);
        if !at_end || !self.composer.borrow().can_delete_boundary(id) {
            return false;
        }
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade() {
                let focus = view.current_composer_focus();
                let update = view.composer.borrow_mut().delete_boundary(id, focus);
                if update.structural {
                    view.apply_composer_update(update);
                }
            }
        });
        true
    }

    pub(super) fn composer_boundary_left(self: &Rc<Self>, id: i32, offset: i32) -> bool {
        if offset != 0 || self.composer.borrow().previous_text_anchor(id).is_none() {
            return false;
        }
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade()
                && let Some(anchor) = view.composer.borrow().previous_text_anchor(id)
            {
                view.focus_composer_at(anchor);
            }
        });
        true
    }

    pub(super) fn composer_boundary_right(self: &Rc<Self>, id: i32, offset: i32) -> bool {
        let at_end = self
            .composer
            .borrow()
            .text_len(id)
            .is_some_and(|length| offset >= 0 && offset as usize == length);
        if !at_end || self.composer.borrow().next_text_anchor(id).is_none() {
            return false;
        }
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade()
                && let Some(anchor) = view.composer.borrow().next_text_anchor(id)
            {
                view.focus_composer_at(anchor);
            }
        });
        true
    }

    pub(super) fn composer_remove_item(self: &Rc<Self>, item_id: i32) {
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade() {
                let focus = view.current_composer_focus();
                let update = view.composer.borrow_mut().remove_attachment(item_id, focus);
                if update.structural {
                    view.apply_composer_update(update);
                }
            }
        });
    }

    pub(super) fn composer_cancel_upload(self: &Rc<Self>, upload_id: i32) {
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade() {
                view.cancel_upload_now(upload_id);
            }
        });
    }

    pub(super) fn composer_pick_files(&self) {
        let anchor = self.current_composer_anchor();
        let tx = self.events_tx.clone();
        self.runtime.spawn(async move {
            match tokio::task::spawn_blocking(file_picker::pick_files).await {
                Ok(Ok(paths)) => {
                    if !paths.is_empty() {
                        let _ = tx.send(InstanceEvent::FilesPicked { paths, anchor });
                    }
                }
                Ok(Err(message)) => {
                    let _ = tx.send(InstanceEvent::FilePickerFailed(message));
                }
                Err(err) => {
                    let _ = tx.send(InstanceEvent::FilePickerFailed(format!(
                        "文件选择器失败：{err}"
                    )));
                }
            }
        });
    }

    pub(super) fn on_composer_capture(&self) {
        self.start_capture(capture::CaptureMode::Region);
    }

    pub(super) fn on_composer_fullscreen_capture(&self) {
        self.start_capture(capture::CaptureMode::Fullscreen);
    }

    fn start_capture(&self, mode: capture::CaptureMode) {
        let anchor = self.current_composer_anchor();
        let tx = self.events_tx.clone();
        self.runtime.spawn(async move {
            match tokio::task::spawn_blocking(move || capture::capture(mode)).await {
                Ok(Ok(paths)) => {
                    if !paths.is_empty() {
                        let _ = tx.send(InstanceEvent::FilesPicked { paths, anchor });
                    }
                }
                Ok(Err(message)) => {
                    let _ = tx.send(InstanceEvent::CaptureFailed(message));
                }
                Err(err) => {
                    let _ = tx.send(InstanceEvent::CaptureFailed(format!(
                        "截图任务失败：{err}"
                    )));
                }
            }
        });
    }
}
