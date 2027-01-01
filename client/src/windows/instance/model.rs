use slint::{Image, ModelRc, SharedString, VecModel};

use crate::client::content::{ResolvedMessage, ResolvedPart};
use crate::{ContentPart, ContentPartKind, ConversationLine, InstanceRole};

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

/// 把解析后的消息转成 Slint 的对话行；每个 `ContentObject` 片段都是独立的一项。
pub fn make_line(message: &ResolvedMessage, show_role: bool, deadline: i32) -> ConversationLine {
    let parts = message.parts.iter().map(make_part).collect::<Vec<_>>();
    let has_image = parts.iter().any(|part| part.has_image);

    ConversationLine {
        role: role_for(&message.role),
        label: message.role.as_str().into(),
        parts: ModelRc::new(VecModel::from(parts)),
        has_image,
        show_role,
        deadline,
        leaving: false,
    }
}

fn make_part(part: &ResolvedPart) -> ContentPart {
    match part {
        ResolvedPart::Text(text) => ContentPart {
            kind: ContentPartKind::Text,
            text: normalize_content(text).into(),
            tags: ModelRc::new(VecModel::from(Vec::<SharedString>::new())),
            ..Default::default()
        },
        ResolvedPart::External {
            subtype,
            name,
            desc,
            tags,
            resource,
            reference,
            image,
        } => {
            let image = image
                .as_ref()
                .and_then(|image| Image::load_from_data(&image.bytes, image.format.as_deref()).ok());
            let has_image = image.is_some();

            ContentPart {
                kind: ContentPartKind::External,
                subtype: subtype.clone().into(),
                name: normalize_content(name).into(),
                desc: desc
                    .as_deref()
                    .map(normalize_content)
                    .unwrap_or_default()
                    .into(),
                tags: ModelRc::new(VecModel::from(
                    tags.iter()
                        .map(|tag| SharedString::from(tag.as_str()))
                        .collect::<Vec<_>>(),
                )),
                resource: resource.clone().unwrap_or_default().into(),
                reference: reference.clone().unwrap_or_default().into(),
                picture: image.unwrap_or_default(),
                has_image,
                ..Default::default()
            }
        }
    }
}
