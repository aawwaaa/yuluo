use crate::client::protocol::InstanceMessage;
use crate::{ConversationLine, InstanceRole};

pub fn role_for(role: &str) -> InstanceRole {
    match role {
        "user" => InstanceRole::User,
        "instance" => InstanceRole::Instance,
        "info" => InstanceRole::Info,
        _ => InstanceRole::Other,
    }
}

pub fn normalize_content(content: &str) -> String {
    content.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn make_line(message: &InstanceMessage, show_role: bool, deadline: i32) -> ConversationLine {
    ConversationLine {
        role: role_for(&message.role),
        label: message.role.as_str().into(),
        content: normalize_content(&message.content).into(),
        show_role,
        deadline,
        leaving: false,
    }
}
