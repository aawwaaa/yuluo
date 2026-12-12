use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub connection: ConnectionConfig,
    pub pet: PetConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct ConnectionConfig {
    pub url: String,
    pub auto_reconnect: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct PetConfig {
    pub enabled: bool,
    pub pinned_instance: String,
    pub passive_opacity: f32,
    pub auto_passive_secs: u64,
    pub width: u32,
    pub height: u32,
    pub margin: i32,
    pub max_lines: usize,
    pub click_through: bool,
    pub show_in_taskbar: bool,
    pub monitor: String,
    /// 消息 append 后多少秒自动移除；0 表示不自动移除。
    pub message_auto_remove: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            connection: ConnectionConfig::default(),
            pet: PetConfig::default()
        }
    }
}

impl Default for ConnectionConfig {
    fn default() -> Self {
        Self {
            url: "ws://127.0.0.1:5172/api/ws".into(),
            auto_reconnect: true,
        }
    }
}

impl Default for PetConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            pinned_instance: "linghe".into(),
            passive_opacity: 0.0,
            auto_passive_secs: 15,
            width: 380,
            height: 560,
            margin: 16,
            max_lines: 500,
            click_through: true,
            show_in_taskbar: false,
            monitor: "primary".into(),
            message_auto_remove: 60
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct WindowState {
    pub pet: PetWindowState,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PetWindowState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset_x: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset_y: Option<i32>,
}

pub fn config_dir() -> PathBuf {
    if let Ok(dir) = env::var("XDG_CONFIG_HOME")
        && !dir.is_empty()
    {
        return PathBuf::from(dir).join("yuluo-client");
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join(".config").join("yuluo-client");
    }
    PathBuf::from(".yuluo-client")
}

pub fn config_path() -> PathBuf {
    config_dir().join("config.toml")
}

pub fn window_state_path() -> PathBuf {
    config_dir().join("window-state.toml")
}

impl Config {
    pub fn load() -> Self {
        let path = config_path();
        match fs::read_to_string(&path) {
            Ok(text) => match toml::from_str::<Config>(&text) {
                Ok(mut cfg) => {
                    cfg.validate();
                    cfg
                }
                Err(err) => {
                    eprintln!("配置解析失败（{}）：{err}，使用默认配置", path.display());
                    Config::default()
                }
            },
            Err(_) => Config::default(),
        }
    }

    fn validate(&mut self) {
        self.pet.passive_opacity = self.pet.passive_opacity.clamp(0.2, 1.0);
        self.pet.width = self.pet.width.clamp(240, 1600);
        self.pet.height = self.pet.height.clamp(240, 1600);
        self.pet.max_lines = self.pet.max_lines.clamp(20, 5000);
        self.pet.margin = self.pet.margin.clamp(0, 400);
        self.pet.message_auto_remove = self.pet.message_auto_remove.min(86_400);
    }
}

impl WindowState {
    pub fn load() -> Self {
        let path = window_state_path();
        match fs::read_to_string(&path) {
            Ok(text) => toml::from_str::<WindowState>(&text).unwrap_or_default(),
            Err(_) => WindowState::default(),
        }
    }

    pub fn save(&self) {
        let path = window_state_path();
        if let Some(parent) = path.parent()
            && let Err(err) = fs::create_dir_all(parent)
        {
            eprintln!("创建配置目录失败（{}）：{err}", parent.display());
            return;
        }
        let text = match toml::to_string(self) {
            Ok(text) => text,
            Err(err) => {
                eprintln!("序列化窗口状态失败：{err}");
                return;
            }
        };
        let tmp = path.with_extension("toml.tmp");
        if let Err(err) = fs::write(&tmp, text) {
            eprintln!("写入窗口状态失败（{}）：{err}", tmp.display());
            return;
        }
        if let Err(err) = fs::rename(&tmp, &path) {
            eprintln!("替换窗口状态失败（{}）：{err}", path.display());
            let _ = fs::remove_file(&tmp);
        }
    }
}
