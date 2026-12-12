//! 配置字段表：代码里定义什么，配置窗口就显示什么。
//!
//! 每个字段提供“读成文本 / 从文本写回”的一对函数，配置窗口只负责展示与
//! 收集文本；类型解析与范围校验在这里完成（范围由 `Config::validate` 再做一遍）。

use crate::config::Config;

/// 输入控件的类型：文本框或选择框（布尔）。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Str,
    Int,
    Float,
    Bool,
}

impl Kind {
    /// 传给 Slint 的 `kind`：0 = string，1 = integer，2 = float，3 = boolean。
    pub fn code(self) -> i32 {
        match self {
            Kind::Str => 0,
            Kind::Int => 1,
            Kind::Float => 2,
            Kind::Bool => 3,
        }
    }
}

#[derive(Clone, Copy)]
pub struct FieldSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub kind: Kind,
    pub help: &'static str,
    pub get: fn(&Config) -> String,
    pub set: fn(&mut Config, &str) -> Result<(), String>,
}

pub struct GroupSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub fields: Vec<FieldSpec>,
}

fn parse_bool(text: &str) -> Result<bool, String> {
    match text.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Ok(true),
        "false" | "0" | "no" | "off" => Ok(false),
        _ => Err(format!("`{text}` 不是布尔值（true/false）")),
    }
}

fn parse_u32(text: &str, name: &str) -> Result<u32, String> {
    text.trim()
        .parse::<u32>()
        .map_err(|_| format!("{name}需要是非负整数，收到 `{text}`"))
}

fn parse_u64(text: &str, name: &str) -> Result<u64, String> {
    text.trim()
        .parse::<u64>()
        .map_err(|_| format!("{name}需要是非负整数，收到 `{text}`"))
}

fn parse_usize(text: &str, name: &str) -> Result<usize, String> {
    text.trim()
        .parse::<usize>()
        .map_err(|_| format!("{name}需要是非负整数，收到 `{text}`"))
}

fn parse_i32(text: &str, name: &str) -> Result<i32, String> {
    text.trim()
        .parse::<i32>()
        .map_err(|_| format!("{name}需要是整数，收到 `{text}`"))
}

fn parse_f32(text: &str, name: &str) -> Result<f32, String> {
    text.trim()
        .parse::<f32>()
        .map_err(|_| format!("{name}需要是小数，收到 `{text}`"))
}

fn text(value: &str) -> String {
    value.trim().to_string()
}

/// 全部配置组。顺序就是左栏顺序。
pub fn groups() -> Vec<GroupSpec> {
    vec![
        GroupSpec {
            key: "connection",
            label: "连接",
            fields: vec![
                FieldSpec {
                    key: "url",
                    label: "服务地址",
                    kind: Kind::Str,
                    help: "WebSocket 地址，例如 ws://127.0.0.1:5172/api/ws",
                    get: |c: &Config| c.connection.url.clone(),
                    set: |c: &mut Config, value: &str| {
                        c.connection.url = text(value);
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "auto_reconnect",
                    label: "自动重连",
                    kind: Kind::Bool,
                    help: "当前实现始终自动重连；保留字段",
                    get: |c: &Config| c.connection.auto_reconnect.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.connection.auto_reconnect = parse_bool(value)?;
                        Ok(())
                    },
                },
            ],
        },
        GroupSpec {
            key: "pet",
            label: "桌宠",
            fields: vec![
                FieldSpec {
                    key: "enabled",
                    label: "启用桌宠",
                    kind: Kind::Bool,
                    help: "关闭后只保留托盘，实例窗口按需打开",
                    get: |c: &Config| c.pet.enabled.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.enabled = parse_bool(value)?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "pinned_instance",
                    label: "桌宠实例",
                    kind: Kind::Str,
                    help: "桌宠默认展示的实例名（订阅路径 [\"inst\", 名字]）",
                    get: |c: &Config| c.pet.pinned_instance.clone(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.pinned_instance = text(value);
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "passive_opacity",
                    label: "被动透明度",
                    kind: Kind::Float,
                    help: "0.2–1.0；仅在合成器可用时生效",
                    get: |c: &Config| c.pet.passive_opacity.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.passive_opacity = parse_f32(value, "被动透明度")?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "auto_passive_secs",
                    label: "自动收起（秒）",
                    kind: Kind::Int,
                    help: "0 = 不自动回被动",
                    get: |c: &Config| c.pet.auto_passive_secs.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.auto_passive_secs = parse_u64(value, "自动收起秒数")?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "width",
                    label: "宽度",
                    kind: Kind::Int,
                    help: "逻辑像素，240–1600；普通窗口忽略",
                    get: |c: &Config| c.pet.width.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.width = parse_u32(value, "宽度")?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "height",
                    label: "高度",
                    kind: Kind::Int,
                    help: "逻辑像素，240–1600；普通窗口忽略",
                    get: |c: &Config| c.pet.height.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.height = parse_u32(value, "高度")?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "margin",
                    label: "默认边距",
                    kind: Kind::Int,
                    help: "没有保存窗口位置时距屏幕右下角的偏移",
                    get: |c: &Config| c.pet.margin.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.margin = parse_i32(value, "默认边距")?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "max_lines",
                    label: "最大消息行数",
                    kind: Kind::Int,
                    help: "20–5000，超出从头部删除",
                    get: |c: &Config| c.pet.max_lines.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.max_lines = parse_usize(value, "最大消息行数")?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "click_through",
                    label: "被动点击穿透",
                    kind: Kind::Bool,
                    help: "被动时把鼠标事件透给下面的窗口",
                    get: |c: &Config| c.pet.click_through.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.click_through = parse_bool(value)?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "show_in_taskbar",
                    label: "任务栏显示",
                    kind: Kind::Bool,
                    help: "已解析，暂未使用",
                    get: |c: &Config| c.pet.show_in_taskbar.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.show_in_taskbar = parse_bool(value)?;
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "monitor",
                    label: "显示器",
                    kind: Kind::Str,
                    help: "primary 或数字索引（如 1）",
                    get: |c: &Config| c.pet.monitor.clone(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.monitor = text(value);
                        Ok(())
                    },
                },
                FieldSpec {
                    key: "message_auto_remove",
                    label: "消息自动移除（秒）",
                    kind: Kind::Int,
                    help: "0 = 不自动移除；上限 86400",
                    get: |c: &Config| c.pet.message_auto_remove.to_string(),
                    set: |c: &mut Config, value: &str| {
                        c.pet.message_auto_remove = parse_u64(value, "消息自动移除秒数")?;
                        Ok(())
                    },
                },
            ],
        },
    ]
}
