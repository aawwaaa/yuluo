//! 资源接口（`protocol/api/res.TLDR.md`）的客户端封装。
//!
//! 上传：`POST /api/res-upload/<encodeURIComponent(name)>`，请求体为原始字节，
//! `Content-Type` 取自文件类型；成功后返回资源 `path`（即资源 id）。
//! 获取：`GET /api/res/<逐段 encodeURIComponent(path)>`。

use std::sync::atomic::AtomicBool;

use serde::Deserialize;

use super::http::{self, HttpError};
use super::protocol::ContentObject;

const UPLOAD_RESPONSE_LIMIT: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UploadError {
    Cancelled,
    Failed(String),
}

impl std::fmt::Display for UploadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UploadError::Cancelled => formatter.write_str("已取消"),
            UploadError::Failed(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for UploadError {}

impl From<HttpError> for UploadError {
    fn from(error: HttpError) -> Self {
        match error {
            HttpError::Cancelled => UploadError::Cancelled,
            HttpError::Message(message) => UploadError::Failed(message),
        }
    }
}

#[derive(Debug, Deserialize)]
struct UploadResponse {
    path: String,
}

#[derive(Debug, Deserialize)]
struct UploadErrorResponse {
    error: Option<String>,
}

/// 与 JavaScript 的 `encodeURIComponent` 对齐：保留 A-Z a-z 0-9 - _ . ! ~ * ' ( )。
pub fn encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let byte = *byte;
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 资源 id 逐段编码：`a/b c.png` → `a/b%20c.png`。
pub fn encode_path(path: &str) -> String {
    path.split('/')
        .map(encode_component)
        .collect::<Vec<_>>()
        .join("/")
}

pub fn upload_path(name: &str) -> String {
    format!("/api/res-upload/{}", encode_component(name))
}

pub fn resource_path(path: &str) -> String {
    format!("/api/res/{}", encode_path(path))
}

/// 把资源 id（或已经是 URL / 以 `/` 开头的相对地址）解析成 `/api/res` URL。
pub fn resource_url(base_origin: &str, path: &str) -> String {
    if path.starts_with("http://")
        || path.starts_with("https://")
        || path.starts_with("file://")
        || path.starts_with("data:")
    {
        return path.to_string();
    }
    if path.starts_with('/') {
        return format!("{base_origin}{path}");
    }
    format!("{base_origin}{}", resource_path(path))
}

fn extension_of(name: &str) -> Option<String> {
    let name = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let (_, ext) = name.rsplit_once('.')?;
    Some(ext.to_ascii_lowercase())
}

/// 与 frontend 的 MultimodalInput 一致的图片判定：扩展名属于图片类型。
pub fn is_image_name(name: &str) -> bool {
    matches!(
        extension_of(name).as_deref(),
        Some("avif" | "bmp" | "gif" | "ico" | "jpe" | "jpeg" | "jpg" | "png" | "svg" | "webp")
    )
}

/// 供 Slint 解码图片时使用的格式名。
pub fn image_format(name: &str) -> Option<String> {
    let ext = extension_of(name)?;
    let format = match ext.as_str() {
        "jpeg" | "jpe" | "jpg" => "jpg",
        "svg" => "svg",
        other => other,
    };
    Some(format.to_string())
}

/// 桌面端拿不到浏览器的 `File.type`，按扩展名补一个 MIME，未知时用二进制流。
pub fn mime_for_name(name: &str) -> &'static str {
    match extension_of(name).as_deref() {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") | Some("jpe") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("txt") | Some("log") => "text/plain",
        Some("md") => "text/markdown",
        Some("json") => "application/json",
        Some("html") | Some("htm") => "text/html",
        Some("css") => "text/css",
        Some("js") | Some("mjs") => "text/javascript",
        Some("ts") | Some("tsx") => "text/typescript",
        Some("csv") => "text/csv",
        Some("xml") => "application/xml",
        Some("toml") => "application/toml",
        Some("yaml") | Some("yml") => "application/yaml",
        Some("pdf") => "application/pdf",
        Some("zip") => "application/zip",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

/// 按协议上传单个资源；成功返回资源 `path`（资源 id）。
pub async fn upload_resource(
    base_origin: &str,
    name: &str,
    mime: &str,
    bytes: &[u8],
    progress: impl Fn(u64, u64) + Send + Sync,
    cancel: &AtomicBool,
) -> Result<String, UploadError> {
    let length = bytes.len().to_string();
    let headers = [("Content-Type", mime), ("Content-Length", length.as_str())];
    let response = http::request(
        base_origin,
        "POST",
        &upload_path(name),
        &headers,
        bytes,
        Some(&progress),
        Some(cancel),
        UPLOAD_RESPONSE_LIMIT,
    )
    .await?;

    if response.status == 200 || response.status == 201 {
        let parsed: UploadResponse = serde_json::from_slice(&response.body)
            .map_err(|err| UploadError::Failed(format!("解析上传响应失败：{err}")))?;
        if parsed.path.is_empty() {
            return Err(UploadError::Failed("上传响应缺少资源路径".to_string()));
        }
        return Ok(parsed.path);
    }

    let message = serde_json::from_slice::<UploadErrorResponse>(&response.body)
        .ok()
        .and_then(|body| body.error)
        .unwrap_or_else(|| format!("HTTP {}", response.status));
    Err(UploadError::Failed(format!(
        "上传失败（{}）：{message}",
        response.status
    )))
}

/// 按 `protocol/message.ts` 构造图片类型的 `external` 内容对象。
pub fn image_content_object(name: &str, path: &str) -> ContentObject {
    ContentObject::External {
        subtype: "image".to_string(),
        icon: Some(path.to_string()),
        name: name.to_string(),
        desc: None,
        tags: Vec::new(),
        meta: None,
        reference: None,
        resource: Some(path.to_string()),
    }
}

/// 按 `protocol/message.ts` 构造文件类型的 `external` 内容对象。
pub fn file_content_object(name: &str, path: &str) -> ContentObject {
    ContentObject::External {
        subtype: "file".to_string(),
        icon: None,
        name: name.to_string(),
        desc: None,
        tags: Vec::new(),
        meta: None,
        reference: None,
        resource: Some(path.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_components_like_encode_uri_component() {
        assert_eq!(encode_component("a b.png"), "a%20b.png");
        assert_eq!(encode_component("中文.txt"), "%E4%B8%AD%E6%96%87.txt");
        assert_eq!(encode_component("a/b\\c"), "a%2Fb%5Cc");
    }

    #[test]
    fn encodes_resource_paths_segment_by_segment() {
        assert_eq!(encode_path("26Jan5/143502/a.png"), "26Jan5/143502/a.png");
        assert_eq!(encode_path("a b/c#d.png"), "a%20b/c%23d.png");
        assert_eq!(
            resource_url("http://127.0.0.1:5172", "a b/c.png"),
            "http://127.0.0.1:5172/api/res/a%20b/c.png"
        );
        assert_eq!(upload_path("a b.png"), "/api/res-upload/a%20b.png");
    }

    #[test]
    fn classifies_images_and_mimes() {
        assert!(is_image_name("a.PNG"));
        assert!(is_image_name("a.jpeg"));
        assert!(!is_image_name("a.txt"));
        assert_eq!(mime_for_name("a.png"), "image/png");
        assert_eq!(mime_for_name("a.unknown"), "application/octet-stream");
        assert_eq!(image_format("a.jpeg").as_deref(), Some("jpg"));
    }

    #[test]
    fn builds_content_objects_per_protocol() {
        assert_eq!(
            image_content_object("a.png", "p/a.png"),
            ContentObject::External {
                subtype: "image".into(),
                icon: Some("p/a.png".into()),
                name: "a.png".into(),
                desc: None,
                tags: vec![],
                meta: None,
                reference: None,
                resource: Some("p/a.png".into()),
            }
        );
        match file_content_object("a.txt", "p/a.txt") {
            ContentObject::External {
                subtype,
                icon,
                resource,
                ..
            } => {
                assert_eq!(subtype, "file");
                assert_eq!(icon, None);
                assert_eq!(resource.as_deref(), Some("p/a.txt"));
            }
            other => panic!("unexpected content object: {other:?}"),
        }
    }
}
