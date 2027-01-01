//! 调用系统截图工具（mark-shot 或 spectacle）。
//!
//! 命令在后台线程运行，结果通过事件通道回到 UI 线程再插入输入框。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::client::resource;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureMode {
    Region,
    Fullscreen,
}

/// 执行截图并返回生成的图片路径；用户取消时返回空列表。
pub fn capture(mode: CaptureMode) -> Result<Vec<PathBuf>, String> {
    if let Some(program) = find_program("mark-shot") {
        return capture_with_mark_shot(&program, mode);
    }
    if let Some(program) = find_program("spectacle") {
        return capture_with_spectacle(&program, mode);
    }
    Err("未检测到截图工具，请自行安装 mark-shot 或 spectacle 后再使用截图".to_string())
}

fn capture_with_mark_shot(program: &Path, mode: CaptureMode) -> Result<Vec<PathBuf>, String> {
    let dir = unique_capture_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|err| format!("创建截图目录失败（{}）：{err}", dir.display()))?;

    let mode_flag = match mode {
        CaptureMode::Region => "-r",
        CaptureMode::Fullscreen => "-f",
    };
    let dir_arg = dir.to_string_lossy().into_owned();
    let output = run(
        program,
        &[mode_flag, "-t", "s", "--output", dir_arg.as_str()],
    )?;

    let mut paths = list_images(&dir);
    paths.sort();
    if paths.is_empty() {
        let _ = std::fs::remove_dir_all(&dir);
        if output.status.success() {
            // 用户取消截图时工具通常正常退出，只是没有产物。
            return Ok(Vec::new());
        }
        return Err(command_error("mark-shot", &output));
    }
    Ok(paths)
}

fn capture_with_spectacle(program: &Path, mode: CaptureMode) -> Result<Vec<PathBuf>, String> {
    let dir = unique_capture_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|err| format!("创建截图目录失败（{}）：{err}", dir.display()))?;
    let path = dir.join("capture.png");
    let path_arg = path.to_string_lossy().into_owned();

    let mode_flag = match mode {
        CaptureMode::Region => "-w",
        CaptureMode::Fullscreen => "-f",
    };
    let mut args = vec![mode_flag];
    if mode == CaptureMode::Region {
        args.push("-u");
    }
    args.extend(["-S", "-n", "-o", path_arg.as_str()]);
    let output = run(program, &args)?;

    if path.is_file() {
        return Ok(vec![path]);
    }
    let _ = std::fs::remove_dir_all(&dir);
    if output.status.success() {
        return Ok(Vec::new());
    }
    Err(command_error("spectacle", &output))
}

fn run(program: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    let name = program
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| program.to_string_lossy().into_owned());
    Command::new(program)
        .args(args)
        .output()
        .map_err(|err| format!("启动 {name} 失败：{err}"))
}

fn command_error(name: &str, output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let message = stderr.trim();
    if message.is_empty() {
        format!("{name} 退出码 {:?}", output.status.code())
    } else {
        format!("{name}: {message}")
    }
}

fn list_images(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(resource::is_image_name)
        })
        .collect()
}

fn unique_capture_dir() -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let id = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "yuluo-capture-{}-{stamp}-{id}",
        std::process::id()
    ))
}

/// 在 PATH 中查找可执行程序。
fn find_program(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}
