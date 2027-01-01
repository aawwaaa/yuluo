# Agent Instructions

This project uses [Slint](https://slint.dev) for its user interface.
It started from the [slint-rust-template](https://github.com/slint-ui/slint-rust-template) template.
This file may be older than the code.
Where they disagree, trust the code, and update this file.

在操作/查看/修改 `client/` 的任何部分前确保 skill `slint` 已加载。

## Build and Run

```sh
cargo build
cargo run
```

## Live Preview

While you work on the UI, build and run the application with live preview.
It compiles much faster, because the `.slint` files aren't compiled to native code.

```sh
SLINT_LIVE_PREVIEW=1 cargo run --features slint/live-preview
```

Use the same environment variable and feature with `cargo build` and `cargo check`.

The running application reloads the `.slint` files when you save them, with no rebuild or restart.
The state your code set, such as properties and models, stays in place.
Rebuild when you rename a property or callback that the code uses.
Use live preview only during development, and keep it out of the build files.

## MCP 调试

Slint 内嵌了 MCP 服务器，可以在运行中的应用里查看元素树、截图、模拟点击和输入。
需要 Slint 1.17+（本项目为 `slint = "1.19"`）。两个环境变量都要设置：

- `SLINT_EMIT_DEBUG_INFO=1`：构建/启动时保留元素 ID 和源码位置，否则看不到元素树、也找不到元素 id。
- `SLINT_MCP_PORT=9315`：指定监听端口，服务器绑定 `127.0.0.1:9315`，MCP 端点为 `http://127.0.0.1:9315/mcp`（Streamable HTTP / JSON-RPC）。

用 `slint-viewer` 调试单个 `.slint` 文件（不写应用代码，release 版 viewer 已内置 mcp）：

```sh
SLINT_EMIT_DEBUG_INFO=1 SLINT_MCP_PORT=9315 slint-viewer filepath.slint
```

用 `cargo run` 调试应用（`mcp` feature 通过命令行传入，不要写进 `Cargo.toml`）：

```sh
SLINT_EMIT_DEBUG_INFO=1 SLINT_MCP_PORT=9315 cargo run --features slint/mcp
```

连接后按 `list_windows` → `get_window_properties` → `get_element_tree`（先用 `maxElements=50`）的顺序查看界面，
再用 `take_screenshot`、`click_element`、`set_element_value`、`dispatch_key_event` 等工具交互并验证效果。
没有图形环境时（CI/容器）再加 `SLINT_BACKEND=headless`。

## Working on the UI

- Check `.slint` changes without a full build with `slint-viewer --check .`.
- Look at a render before you call UI work done:
  use the plugin's preview, or a screenshot of the live-preview application.
- When the UI changes visibly, update the screenshots in `README.md`.
- Format changed `.slint` files with `slint-lsp format -i <file>`.
