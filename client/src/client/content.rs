//! 把 `ContentObject` 解析成客户端可渲染的内容。
//!
//! `external` 的图片在 tokio 工作线程里读取/下载为字节，UI 线程再交给 Slint
//! 解码成 `Image`，这样不会在 UI 线程做网络 I/O。

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::protocol::ContentObject;

const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct ResolvedImage {
    pub bytes: Vec<u8>,
    pub format: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ResolvedPart {
    Text(String),
    External {
        subtype: String,
        name: String,
        desc: Option<String>,
        tags: Vec<String>,
        resource: Option<String>,
        reference: Option<String>,
        image: Option<ResolvedImage>,
    },
}

#[derive(Debug, Clone)]
pub struct ResolvedMessage {
    pub role: String,
    pub parts: Vec<ResolvedPart>,
}

/// 把连接 URL 的 origin 转成 HTTP 地址：`ws://host:port/...` → `http://host:port`。
pub fn http_base_from_url(url: &str) -> Option<String> {
    let (scheme, rest) = if let Some(rest) = url.strip_prefix("ws://") {
        ("http", rest)
    } else if let Some(rest) = url.strip_prefix("wss://") {
        ("https", rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        ("http", rest)
    } else if let Some(rest) = url.strip_prefix("https://") {
        ("https", rest)
    } else {
        return None;
    };
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() {
        return None;
    }
    Some(format!("{scheme}://{authority}"))
}

pub fn http_resource_base_from_url(url: &str) -> Option<String> {
    let url = http_base_from_url(url);
    url.map(|url| format!("{url}/api/res"))
}

/// 把 external 的 `res` 解析成浏览器可直接打开的 URL。
///
/// 已经是完整 URL 的原样返回；`/path` 和相对路径按前端 `<img src>` 的规则
/// 解析为后端同源地址。
pub fn resolve_resource_url(res: &str, base_url: Option<&str>) -> String {
    if res.starts_with("http://")
        || res.starts_with("https://")
        || res.starts_with("file://")
        || res.starts_with("data:")
    {
        return res.to_string();
    }
    match base_url {
        Some(base) if res.starts_with('/') => format!("{base}{res}"),
        Some(base) => format!("{base}/{res}"),
        None => res.to_string(),
    }
}

/// 递归展开数组/空内容，加载 external 图片，得到按顺序排列的渲染片段。
pub async fn resolve_content(
    content: &ContentObject,
    base_url: Option<&str>,
) -> Vec<ResolvedPart> {
    let mut flat = Vec::new();
    flatten(content, &mut flat);

    let mut parts = Vec::with_capacity(flat.len());
    for item in flat {
        match item {
            ContentObject::Text { content } => {
                if !content.is_empty() {
                    parts.push(ResolvedPart::Text(content.clone()));
                }
            }
            ContentObject::External {
                subtype,
                icon,
                name,
                desc,
                tags,
                reference,
                resource,
                ..
            } => {
                let icon = icon.as_deref().filter(|icon| !icon.is_empty());
                let image = if subtype == "image" {
                    match icon {
                        Some(res) => load_image(res, base_url).await,
                        None => None,
                    }
                } else {
                    None
                };
                parts.push(ResolvedPart::External {
                    subtype: subtype.clone(),
                    name: name.clone(),
                    desc: desc.clone(),
                    tags: tags.clone(),
                    resource: resource.clone(),
                    reference: reference.clone(),
                    image,
                });
            }
            ContentObject::Empty | ContentObject::Array { .. } => {}
        }
    }
    parts
}

fn flatten<'a>(content: &'a ContentObject, out: &mut Vec<&'a ContentObject>) {
    match content {
        ContentObject::Array { content } => {
            for item in content {
                flatten(item, out);
            }
        }
        ContentObject::Empty => {}
        other => out.push(other),
    }
}

async fn load_image(res: &str, base_url: Option<&str>) -> Option<ResolvedImage> {
    if res.starts_with("data:") {
        let (bytes, format) = decode_data_uri(res)?;
        return Some(ResolvedImage { bytes, format });
    }

    if let Some(path) = res.strip_prefix("file://") {
        return read_local_image(&percent_decode_string(path));
    }

    if res.starts_with("http://") {
        let (bytes, format) = fetch_http(res).await?;
        return Some(ResolvedImage {
            bytes,
            format: format.or_else(|| format_from_path(res)),
        });
    }

    if res.starts_with("https://") {
        // 连接层目前使用明文 ws/http，没有 TLS 客户端依赖。
        return None;
    }

    // 兼容直接给出本地路径的情况；失败后再按前端 `<img src>` 的规则
    // 解析为后端同源 URL。
    if let Some(image) = read_local_image(res) {
        return Some(image);
    }

    let base = base_url?;
    let url = if res.starts_with('/') {
        format!("{base}{res}")
    } else {
        format!("{base}/{res}")
    };
    if url.starts_with("http://") {
        let (bytes, format) = fetch_http(&url).await?;
        return Some(ResolvedImage {
            bytes,
            format: format.or_else(|| format_from_path(res)),
        });
    }
    None
}

fn read_local_image(path: &str) -> Option<ResolvedImage> {
    let path = std::path::Path::new(path);
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES as u64 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let format = format_from_path(&path.to_string_lossy());
    Some(ResolvedImage { bytes, format })
}

async fn fetch_http(url: &str) -> Option<(Vec<u8>, Option<String>)> {
    let rest = url.strip_prefix("http://")?;
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let path = if authority_end < rest.len() && rest[authority_end..].starts_with('/') {
        &rest[authority_end..]
    } else {
        "/"
    };
    let (host, port) = split_host_port(authority)?;

    let mut stream = match tokio::time::timeout(
        HTTP_TIMEOUT,
        TcpStream::connect((host.as_str(), port)),
    )
    .await
    {
        Ok(Ok(stream)) => stream,
        _ => return None,
    };
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nAccept: image/*,*/*\r\n\r\n"
    );
    if !matches!(
        tokio::time::timeout(HTTP_TIMEOUT, stream.write_all(request.as_bytes())).await,
        Ok(Ok(()))
    ) {
        return None;
    }

    let mut raw = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let read = match tokio::time::timeout(HTTP_TIMEOUT, stream.read(&mut buffer)).await {
            Ok(Ok(read)) => read,
            _ => return None,
        };
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&buffer[..read]);
        if raw.len() > MAX_IMAGE_BYTES + 64 * 1024 {
            return None;
        }
    }
    parse_http_response(&raw)
}

fn split_host_port(authority: &str) -> Option<(String, u16)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = rest[..end].to_string();
        let port = rest[end + 1..]
            .strip_prefix(':')
            .and_then(|port| port.parse().ok())
            .unwrap_or(80);
        return Some((host, port));
    }
    if let Some((host, port)) = authority.rsplit_once(':') {
        if !host.contains(':') {
            return Some((host.to_string(), port.parse().ok()?));
        }
    }
    Some((authority.to_string(), 80))
}

fn parse_http_response(raw: &[u8]) -> Option<(Vec<u8>, Option<String>)> {
    let header_end = find_bytes(raw, b"\r\n\r\n")?;
    let header = std::str::from_utf8(&raw[..header_end]).ok()?;
    let mut lines = header.split("\r\n");
    let status = lines.next()?;
    if status.split_whitespace().nth(1) != Some("200") {
        return None;
    }

    let mut content_length = None;
    let mut chunked = false;
    let mut content_type = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim();
        match name.as_str() {
            "content-length" => content_length = value.parse::<usize>().ok(),
            "transfer-encoding" => chunked = value.to_ascii_lowercase().contains("chunked"),
            "content-type" => content_type = Some(value.to_string()),
            _ => {}
        }
    }

    let body = &raw[header_end + 4..];
    let bytes = if chunked {
        decode_chunked(body)?
    } else if let Some(length) = content_length {
        if body.len() < length || length > MAX_IMAGE_BYTES {
            return None;
        }
        body[..length].to_vec()
    } else {
        body.to_vec()
    };
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    Some((
        bytes,
        content_type
            .as_deref()
            .and_then(format_from_content_type),
    ))
}

fn decode_chunked(mut body: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = find_bytes(body, b"\r\n")?;
        let line = std::str::from_utf8(&body[..line_end]).ok()?;
        let size = usize::from_str_radix(line.split(';').next()?.trim(), 16).ok()?;
        body = &body[line_end + 2..];
        if size == 0 {
            break;
        }
        if body.len() < size + 2 || out.len() + size > MAX_IMAGE_BYTES {
            return None;
        }
        out.extend_from_slice(&body[..size]);
        if &body[size..size + 2] != b"\r\n" {
            return None;
        }
        body = &body[size + 2..];
    }
    Some(out)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn decode_data_uri(uri: &str) -> Option<(Vec<u8>, Option<String>)> {
    let rest = uri.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mut meta_parts = meta.split(';');
    let mime = meta_parts.next().unwrap_or("");
    let is_base64 = meta_parts.any(|part| part.eq_ignore_ascii_case("base64"));
    let format = if mime.is_empty() {
        None
    } else {
        format_from_content_type(mime)
    };
    let bytes = if is_base64 {
        decode_base64(data)?
    } else {
        percent_decode(data)
    };
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    Some((bytes, format))
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn percent_decode(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_value(bytes[index + 1]), hex_value(bytes[index + 2])) {
                out.push(high * 16 + low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    out
}

fn percent_decode_string(input: &str) -> String {
    String::from_utf8_lossy(&percent_decode(input)).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn format_from_content_type(value: &str) -> Option<String> {
    let mime = value.split(';').next()?.trim().to_ascii_lowercase();
    let format = match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/svg+xml" => "svg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        _ => return None,
    };
    Some(format.to_string())
}

fn format_from_path(path: &str) -> Option<String> {
    let path = path.split(['?', '#']).next().unwrap_or(path);
    let ext = std::path::Path::new(path)
        .extension()?
        .to_str()?
        .to_ascii_lowercase();
    let format = match ext.as_str() {
        "jpeg" => "jpg".to_string(),
        _ => ext,
    };
    Some(format)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_base_from_ws_url() {
        assert_eq!(
            http_base_from_url("ws://127.0.0.1:5172/api/ws").as_deref(),
            Some("http://127.0.0.1:5172")
        );
    }

    #[test]
    fn resolves_resource_url_for_browser() {
        let base = Some("http://127.0.0.1:5172");
        assert_eq!(
            resolve_resource_url("/test_image_1.png", base),
            "http://127.0.0.1:5172/test_image_1.png"
        );
        assert_eq!(
            resolve_resource_url("test_image_1.png", base),
            "http://127.0.0.1:5172/test_image_1.png"
        );
        assert_eq!(
            resolve_resource_url("https://example.com/a.png", base),
            "https://example.com/a.png"
        );
        assert_eq!(resolve_resource_url("/a.png", None), "/a.png");
    }

    #[tokio::test]
    async fn resolves_text_and_array_content() {
        let content: ContentObject = serde_json::from_value(serde_json::json!({
            "type": "array",
            "content": [
                {"type": "text", "content": "你好"},
                {"type": "empty"},
                {"type": "array", "content": [{"type": "text", "content": "世界"}]}
            ]
        }))
        .unwrap();
        let parts = resolve_content(&content, None).await;
        let texts = parts
            .iter()
            .filter_map(|part| match part {
                ResolvedPart::Text(text) => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(texts, vec!["你好", "世界"]);
    }

    #[test]
    fn decodes_base64_data_uri() {
        let (bytes, format) = decode_data_uri("data:image/png;base64,aGVsbG8=").unwrap();
        assert_eq!(bytes, b"hello");
        assert_eq!(format.as_deref(), Some("png"));
    }
}
