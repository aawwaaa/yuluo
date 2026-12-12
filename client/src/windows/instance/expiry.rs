//! 消息定时移除：到期先标记淡出，动画结束后再从模型里删掉。
//!
//! 到期时刻存在每条 `ConversationLine` 的 `deadline` 里，单位是进程单调时钟
//! 的毫秒；0 表示不自动移除（`config.message_auto_remove = 0`）。

use slint::Model;

use crate::InstanceRole;

use super::InstanceView;

/// 淡出动画是 message-row.slint 里的 220ms，这里留一点余量再删行。
const FADE_OUT_MS: i32 = 240;

impl InstanceView {
    /// 进程启动至今的毫秒数。
    ///
    /// 截断成 i32 后约 24.8 天环绕一次；比较时统一用 wrapping 差值，
    /// 只要消息存活时间远小于半个环绕周期就没问题。
    pub(super) fn now_ms(&self) -> i32 {
        self.epoch.elapsed().as_millis() as i32
    }

    /// 新消息的到期时刻；0 表示不自动移除。
    pub(super) fn new_deadline(&self) -> i32 {
        let secs = self.config.pet.message_auto_remove;
        if secs == 0 {
            return 0;
        }
        let ttl = secs.saturating_mul(1000).min(i32::MAX as u64) as i32;
        self.now_ms().wrapping_add(ttl)
    }

    /// 由 pump 每帧调用：到期的行先开始淡出，淡出完的行移除。
    pub(super) fn expire_lines(&self) {
        if !self.pet_shell {
            return;
        }
        let count = self.lines.row_count();
        if count == 0 {
            return;
        }

        let now = self.now_ms();
        let mut expired = Vec::new();
        for index in 0..count {
            let Some(mut line) = self.lines.row_data(index) else {
                continue;
            };
            if line.deadline == 0 || now.wrapping_sub(line.deadline) < 0 {
                continue;
            }
            if line.leaving {
                expired.push(index);
            } else {
                line.leaving = true;
                line.deadline = now.wrapping_add(FADE_OUT_MS);
                self.lines.set_row_data(index, line);
            }
        }

        if expired.is_empty() {
            return;
        }
        for index in expired.into_iter().rev() {
            self.lines.remove(index);
            self.fix_show_role(index);
        }
        if self.stick_to_bottom.get() {
            // 行移除后布局会收缩，多等两帧再贴底。
            self.scroll_retries.set(3);
        }
    }

    /// 删行后让该位置（以及首行）在需要时重新显示角色标签。
    pub(super) fn fix_show_role(&self, index: usize) {
        let Some(line) = self.lines.row_data(index) else {
            return;
        };
        if line.role == InstanceRole::Info || line.show_role {
            return;
        }
        let first_of_run = index == 0
            || self
                .lines
                .row_data(index - 1)
                .map(|previous| previous.role != line.role)
                .unwrap_or(true);
        if first_of_run {
            let mut line = line;
            line.show_role = true;
            self.lines.set_row_data(index, line);
        }
    }
}
