//! 调用系统文件选择器（KDE 的 kdialog 或 zenity）。
//!
//! Slint 没有跨平台文件对话框，桌面端用系统自带工具最省依赖；
//! 命令在后台线程运行，结果通过事件通道回到 UI 线程。

use std::path::PathBuf;
use std::process::Command;

/// 弹出可多选的打开文件对话框。用户取消返回空列表。
pub fn pick_files() -> Result<Vec<PathBuf>, String> {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());

    if let Some(result) = try_program(
        "kdialog",
        &[
            "--getopenfilename",
            "--multiple",
            "--separate-output",
            home.as_str(),
        ],
    ) {
        return result;
    }

    let separator = format!("--separator={}", '\n');
    if let Some(result) = try_program(
        "zenity",
        &["--file-selection", "--multiple", separator.as_str()],
    ) {
        return result;
    }

    Err("找不到可用的文件选择器（kdialog / zenity）".to_string())
}

fn try_program(program: &str, args: &[&str]) -> Option<Result<Vec<PathBuf>, String>> {
    let output = match Command::new(program).args(args).output() {
        Ok(output) => output,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
        Err(err) => return Some(Err(format!("启动 {program} 失败：{err}"))),
    };

    if output.status.success() {
        return Some(Ok(parse_paths(&output.stdout)));
    }

    // kdialog / zenity 用退出码 1 表示用户取消。
    if output.status.code() == Some(1) && output.stdout.is_empty() {
        return Some(Ok(Vec::new()));
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    let message = stderr.trim();
    Some(Err(if message.is_empty() {
        format!("{program} 退出码 {:?}", output.status.code())
    } else {
        format!("{program}: {message}")
    }))
}

fn parse_paths(stdout: &[u8]) -> Vec<PathBuf> {
    String::from_utf8_lossy(stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(PathBuf::from)
        .collect()
}
