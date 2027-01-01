//! 极简 HTTP/1.1 客户端。
//!
//! 客户端目前只连接明文 HTTP 的同源后端（连接地址由 WebSocket URL 推导），
//! 所以这里直接基于 `tokio::net::TcpStream` 实现请求与响应解析，不引入额外依赖。
//! 资源上传与图片加载共用这一层。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEADER_BYTES: usize = 64 * 1024;
const READ_CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub enum HttpError {
    Cancelled,
    Message(String),
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HttpError::Cancelled => formatter.write_str("已取消"),
            HttpError::Message(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for HttpError {}

pub struct HttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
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

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|cancel| cancel.load(Ordering::Relaxed))
}

/// 发送一个 HTTP 请求并读取完整响应。
///
/// `body` 会按块写入，每写完一块调用 `progress(sent, total)`；
/// `cancel` 被置位后尽快返回 `HttpError::Cancelled`。
pub async fn request(
    base: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
    progress: Option<&(dyn Fn(u64, u64) + Send + Sync)>,
    cancel: Option<&AtomicBool>,
    max_body: usize,
) -> Result<HttpResponse, HttpError> {
    if is_cancelled(cancel) {
        return Err(HttpError::Cancelled);
    }

    let (authority, host, port) = parse_origin(base)?;
    let mut stream =
        match tokio::time::timeout(HTTP_TIMEOUT, TcpStream::connect((host.as_str(), port))).await {
            Ok(Ok(stream)) => stream,
            Ok(Err(err)) => return Err(HttpError::Message(format!("连接失败：{err}"))),
            Err(_) => return Err(HttpError::Message("连接超时".to_string())),
        };

    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nAccept: */*\r\n"
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");

    if !matches!(
        tokio::time::timeout(HTTP_TIMEOUT, stream.write_all(head.as_bytes())).await,
        Ok(Ok(()))
    ) {
        return Err(HttpError::Message("发送请求头失败".to_string()));
    }

    let total = body.len() as u64;
    let mut sent = 0u64;
    for chunk in body.chunks(READ_CHUNK) {
        if is_cancelled(cancel) {
            return Err(HttpError::Cancelled);
        }
        if !matches!(
            tokio::time::timeout(HTTP_TIMEOUT, stream.write_all(chunk)).await,
            Ok(Ok(()))
        ) {
            return Err(HttpError::Message("发送请求体失败".to_string()));
        }
        sent += chunk.len() as u64;
        if let Some(progress) = progress {
            progress(sent, total);
        }
    }

    let limit = max_body
        .saturating_mul(2)
        .saturating_add(MAX_HEADER_BYTES)
        .saturating_add(READ_CHUNK);
    let mut raw = Vec::new();
    let mut buffer = [0u8; READ_CHUNK];
    loop {
        if is_cancelled(cancel) {
            return Err(HttpError::Cancelled);
        }
        match tokio::time::timeout(HTTP_TIMEOUT, stream.read(&mut buffer)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(read)) => {
                raw.extend_from_slice(&buffer[..read]);
                if raw.len() > limit {
                    return Err(HttpError::Message("响应过大".to_string()));
                }
            }
            Ok(Err(err)) => return Err(HttpError::Message(format!("读取响应失败：{err}"))),
            Err(_) => return Err(HttpError::Message("读取响应超时".to_string())),
        }
    }
    parse_http_response(&raw, max_body)
}

/// 发一个 GET 请求到完整 URL（仅 http://）。
pub async fn get(url: &str, max_body: usize) -> Result<HttpResponse, HttpError> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| HttpError::Message(format!("仅支持明文 HTTP 地址：{url}")))?;
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let base = format!("http://{}", &rest[..authority_end]);
    let path = if rest[authority_end..].starts_with('/') {
        &rest[authority_end..]
    } else {
        "/"
    };
    request(
        &base,
        "GET",
        path,
        &[("Accept", "image/*,*/*")],
        &[],
        None,
        None,
        max_body,
    )
    .await
}

fn parse_origin(base: &str) -> Result<(String, String, u16), HttpError> {
    let rest = base
        .strip_prefix("http://")
        .ok_or_else(|| HttpError::Message(format!("仅支持明文 HTTP 地址：{base}")))?;
    let authority = rest.split('/').next().unwrap_or(rest);
    if authority.is_empty() {
        return Err(HttpError::Message(format!("无效的 HTTP 地址：{base}")));
    }
    let (host, port) = split_host_port(authority)
        .ok_or_else(|| HttpError::Message(format!("无法解析 HTTP 地址：{base}")))?;
    Ok((authority.to_string(), host, port))
}

fn parse_http_response(raw: &[u8], max_body: usize) -> Result<HttpResponse, HttpError> {
    let header_end = find_bytes(raw, b"\r\n\r\n")
        .ok_or_else(|| HttpError::Message("响应缺少头部".to_string()))?;
    let header = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| HttpError::Message("响应头部不是 UTF-8".to_string()))?;
    let mut lines = header.split("\r\n");
    let status = lines
        .next()
        .ok_or_else(|| HttpError::Message("响应缺少状态行".to_string()))?;
    let status_code = status
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| HttpError::Message("无法解析响应状态码".to_string()))?;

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
        decode_chunked(body, max_body)?
    } else if let Some(length) = content_length {
        if length > max_body {
            return Err(HttpError::Message("响应体超过大小上限".to_string()));
        }
        if body.len() < length {
            return Err(HttpError::Message("响应体不完整".to_string()));
        }
        body[..length].to_vec()
    } else {
        if body.len() > max_body {
            return Err(HttpError::Message("响应体超过大小上限".to_string()));
        }
        body.to_vec()
    };

    Ok(HttpResponse {
        status: status_code,
        content_type,
        body: bytes,
    })
}

fn decode_chunked(mut body: &[u8], max_body: usize) -> Result<Vec<u8>, HttpError> {
    let mut out = Vec::new();
    loop {
        let line_end = find_bytes(body, b"\r\n")
            .ok_or_else(|| HttpError::Message("分块响应不完整".to_string()))?;
        let line = std::str::from_utf8(&body[..line_end])
            .map_err(|_| HttpError::Message("分块长度不是 UTF-8".to_string()))?;
        let size = usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| HttpError::Message("无法解析分块长度".to_string()))?;
        body = &body[line_end + 2..];
        if size == 0 {
            break;
        }
        if body.len() < size + 2 || out.len() + size > max_body {
            return Err(HttpError::Message("分块响应超过大小上限".to_string()));
        }
        out.extend_from_slice(&body[..size]);
        if &body[size..size + 2] != b"\r\n" {
            return Err(HttpError::Message("分块响应格式错误".to_string()));
        }
        body = &body[size + 2..];
    }
    Ok(out)
}

pub fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
