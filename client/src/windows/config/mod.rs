//! 配置窗口：按代码里定义的字段编辑 `~/.config/yuluo-client/config.toml`。
//!
//! 左栏是配置组（连接 / 桌宠），右栏是该组的字段：文本框或布尔选择框。
//! 字段表在 `fields.rs`，读取时用 `Config::load()`，文件缺失的键会由默认值
//! 补上，所以“哪怕文件里没有”也能看到全部可用配置项。
//!
//! 保存时把全部字段写回（先 `Config::validate` 做范围校验，再原子写盘），
//! 并把新配置同步给 `App`；已在运行的窗口/桌宠不重建，重启后生效。

mod callbacks;
mod fields;

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use std::time::Duration;

use slint::winit_030::WinitWindowAccessor;
use slint::{ComponentHandle, ModelRc, SharedString, Timer, VecModel};

use crate::config::{Config, config_path};
use crate::{ConfigField, ConfigGroup, ConfigWindow};

use fields::{GroupSpec, groups};

pub struct ConfigView {
    ui: ConfigWindow,
    /// 编辑器里的工作副本；保存成功后才同步给 `shared`。
    config: RefCell<Config>,
    /// 与 `App` 共享的运行中配置。
    shared: Rc<RefCell<Config>>,
    groups: Vec<GroupSpec>,
    field_model: Rc<VecModel<ConfigField>>,
    /// 每个分组、每个字段的编辑文本，与 `field_model` 对齐。
    values: RefCell<Vec<Vec<String>>>,
    selected: Cell<usize>,
    self_weak: RefCell<Weak<ConfigView>>,
    close_hook: RefCell<Option<Box<dyn FnOnce()>>>,
}

impl ConfigView {
    pub fn new(shared: Rc<RefCell<Config>>) -> Result<Rc<Self>, slint::PlatformError> {
        let ui = ConfigWindow::new()?;
        let groups = groups();

        let group_model = Rc::new(VecModel::from(
            groups
                .iter()
                .map(|group| ConfigGroup {
                    key: SharedString::from(group.key),
                    label: SharedString::from(group.label),
                    count: group.fields.len() as i32,
                })
                .collect::<Vec<_>>(),
        ));
        let field_model = Rc::new(VecModel::from(Vec::<ConfigField>::new()));

        ui.set_groups(ModelRc::from(group_model.clone()));
        ui.set_fields(ModelRc::from(field_model.clone()));
        ui.set_config_path(SharedString::from(config_path().display().to_string()));
        ui.set_status(SharedString::from(""));
        ui.set_status_error(false);
        ui.set_selected_group(0);
        ui.set_selected_group_label(SharedString::from(""));

        let view = Rc::new(Self {
            ui,
            config: RefCell::new(Config::load()),
            shared,
            groups,
            field_model,
            values: RefCell::new(Vec::new()),
            selected: Cell::new(0),
            self_weak: RefCell::new(Weak::new()),
            close_hook: RefCell::new(None),
        });
        *view.self_weak.borrow_mut() = Rc::downgrade(&view);
        view.reset_values();
        view.rebuild_fields();
        Ok(view)
    }

    pub fn start(self: &Rc<Self>) {
        self.register_callbacks();

        // 关窗 = 隐藏 + 通知 App 把窗口从注册表里摘掉（延后执行）。
        let weak = self.self_weak.borrow().clone();
        self.ui.window().on_close_requested(move || {
            if let Some(view) = weak.upgrade() {
                view.invoke_close_hook();
            }
            slint::CloseRequestResponse::HideWindow
        });

        if let Err(err) = self.ui.show() {
            eprintln!("显示配置窗口失败：{err}");
        }
    }

    /// 已经开着时再次打开：显示并聚焦。
    pub fn show_window(&self) {
        if !self.ui.window().is_visible()
            && let Err(err) = self.ui.show()
        {
            eprintln!("显示配置窗口失败：{err}");
        }
        self.ui.window().with_winit_window(|native| {
            let _ = native.focus_window();
        });
    }

    pub fn set_close_hook(&self, hook: Box<dyn FnOnce()>) {
        *self.close_hook.borrow_mut() = Some(hook);
    }

    fn invoke_close_hook(&self) {
        if let Some(hook) = self.close_hook.borrow_mut().take() {
            hook();
        }
    }

    /// 用工作副本刷新所有分组的编辑文本。
    fn reset_values(&self) {
        let config = self.config.borrow();
        let all = self
            .groups
            .iter()
            .map(|group| {
                group
                    .fields
                    .iter()
                    .map(|field| (field.get)(&config))
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        drop(config);
        *self.values.borrow_mut() = all;
    }

    /// 重建右栏字段模型（当前分组）。
    fn rebuild_fields(&self) {
        let group_index = self.selected.get().min(self.groups.len() - 1);
        let group = &self.groups[group_index];
        let values = self.values.borrow();

        let rows = group
            .fields
            .iter()
            .enumerate()
            .map(|(index, field)| {
                let text = values
                    .get(group_index)
                    .and_then(|group_values| group_values.get(index))
                    .cloned()
                    .unwrap_or_else(|| String::new());
                ConfigField {
                    key: SharedString::from(field.key),
                    label: SharedString::from(field.label),
                    kind: field.kind.code(),
                    checked: text.trim() == "true",
                    text: SharedString::from(text),
                    help: SharedString::from(field.help),
                }
            })
            .collect::<Vec<_>>();
        drop(values);

        self.field_model.set_vec(rows);
        self.ui.set_selected_group(group_index as i32);
        self.ui
            .set_selected_group_label(SharedString::from(group.label));
    }

    fn select_group(&self, index: usize) {
        if index >= self.groups.len() || index == self.selected.get() {
            return;
        }
        self.selected.set(index);
        self.rebuild_fields();
    }

    fn edit_field(&self, index: usize, text: String) {
        let group_index = self.selected.get();
        if let Some(slot) = self
            .values
            .borrow_mut()
            .get_mut(group_index)
            .and_then(|group| group.get_mut(index))
        {
            *slot = text;
        }
    }

    /// 布尔选择框：只更新编辑值。
    ///
    /// 勾选状态由 Slint 侧自己翻转（见 `CheckBox`），这里不在回调里改模型：
    /// 在模型的条目回调里 `set_row_data`，会把正在执行的条目子树替换掉。
    fn toggle_field(&self, index: usize, checked: bool) {
        let group_index = self.selected.get();
        if let Some(slot) = self
            .values
            .borrow_mut()
            .get_mut(group_index)
            .and_then(|group| group.get_mut(index))
        {
            *slot = checked.to_string();
        }
    }

    /// 把编辑文本写进工作副本（不落盘）。
    fn commit(&self) -> Result<(), String> {
        let mut config = self.config.borrow().clone();
        let values = self.values.borrow();
        for (group_index, group) in self.groups.iter().enumerate() {
            for (field_index, field) in group.fields.iter().enumerate() {
                let Some(text) = values
                    .get(group_index)
                    .and_then(|group_values| group_values.get(field_index))
                else {
                    continue;
                };
                if let Err(err) = (field.set)(&mut config, text) {
                    return Err(format!("{} · {}：{err}", group.label, field.label));
                }
            }
        }
        drop(values);
        config.validate();
        *self.config.borrow_mut() = config;
        Ok(())
    }

    /// 延后一帧重建模型：不要在被点击的按钮回调里替换正在渲染的模型。
    fn refresh_later(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(view) = weak.upgrade() {
                view.reset_values();
                view.rebuild_fields();
            }
        });
    }

    fn save(self: &Rc<Self>) {
        if let Err(err) = self.commit() {
            self.set_status(&format!("保存失败：{err}"), true);
            return;
        }

        let config = self.config.borrow().clone();
        match config.save() {
            Ok(()) => {
                *self.shared.borrow_mut() = config;
                self.set_status(
                    &format!(
                        "已保存到 {}（窗口/桌宠相关配置需重启进程生效）",
                        config_path().display()
                    ),
                    false,
                );
                self.refresh_later();
            }
            Err(err) => self.set_status(&format!("保存失败：{err}"), true),
        }
    }

    fn reload(self: &Rc<Self>) {
        *self.config.borrow_mut() = Config::load();
        self.set_status("已从磁盘重新加载", false);
        self.refresh_later();
    }

    fn reset_defaults(self: &Rc<Self>) {
        *self.config.borrow_mut() = Config::default();
        self.set_status("已恢复默认值（未保存）", false);
        self.refresh_later();
    }

    fn set_status(&self, message: &str, error: bool) {
        self.ui.set_status(SharedString::from(message));
        self.ui.set_status_error(error);
    }
}
