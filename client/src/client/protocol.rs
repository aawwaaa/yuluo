use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub fn path_key(path: &[String]) -> String {
    path.join(",")
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ClientMessage {
    Attach {
        path: Vec<String>,
    },
    Detach {
        path: Vec<String>,
    },
    Invoke {
        id: String,
        path: Vec<String>,
        name: String,
        args: Vec<Value>,
    },
    Result {
        id: String,
        #[serde(rename = "isError")]
        is_error: bool,
        data: Option<Value>,
        error: Option<Value>,
    },
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ServerMessage {
    Event {
        path: Vec<String>,
        event: String,
        args: Vec<Value>,
    },
    Data {
        path: Vec<String>,
        data: Value,
    },
    Result {
        id: String,
        #[serde(rename = "isError", default)]
        is_error: bool,
        #[serde(default)]
        data: Option<Value>,
        #[serde(default)]
        error: Option<Value>,
    },
    Call {
        id: String,
        path: Vec<String>,
        name: String,
        args: Vec<Value>,
    },
    Ping,
}

/// `["inst"]` 的 data 形状，对应 protocol/base.ts 的 ClientBusIInstanceManager。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstanceManagerData {
    /// `[name, path]`：实例名和它的 Bus 路径。
    pub instances: Vec<(String, Vec<String>)>,
}

impl InstanceManagerData {
    /// 实例名列表（托盘菜单/左栏用）。
    pub fn names(&self) -> Vec<String> {
        self.instances
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    }
}

/// `["inst", "linghe"]` 的 data 形状，对应 protocol/base.ts 的 ClientBusIInstance。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstanceData {
    pub agent: Vec<String>,
    /// "idle" / "run"；未知值按 run 展示，所以留着 String。
    pub state: String,
    pub modules: BTreeMap<String, InstanceModuleRef>,
    pub status_data: Option<StatusData>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// 线上形态：{"emotion": ["emotion", ["inst","linghe","modules","emotion"]]}
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct InstanceModuleRef(pub String, pub Vec<String>);

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StatusData {
    #[serde(rename = "type")]
    pub kind: String,
    pub message: String,
    pub meta: Value,
}

/// 消息内容，对应 protocol/message.ts 的 `ContentObject`。
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ContentObject {
    Empty,
    Text {
        content: String,
    },
    /// `image` / `file` 等附件共用 `external` 结构；`subtype` 区分具体类型。
    External {
        subtype: String,
        #[serde(default)]
        icon: Option<String>,
        #[serde(default)]
        name: String,
        #[serde(default)]
        desc: Option<String>,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default, rename = "ref")]
        reference: Option<String>,
        #[serde(default, rename = "res")]
        resource: Option<String>,
    },
    Array {
        content: Vec<ContentObject>,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct InstanceMessage {
    pub role: String,
    pub content: ContentObject,
}
