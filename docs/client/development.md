# 开发、运行与调试

本文覆盖本地构建、运行、无后端调试、手工验收和常见故障。实例行为见 [instance-window.md](instance-window.md)。

## 1. 前置条件

- Linux + X11 或 XWayland（项目强制 X11 后端）。
- Rust 工具链（edition 2024；当前环境 rustc 1.100.1）。
- 能访问 `ws://127.0.0.1:5172/api/ws` 的服务端，或使用本文的 stub。
- Slint 的 X11 依赖（winit/X11/EGL/字体）由 Cargo 拉取；没有 GPU 时出现 `MESA: error: Failed to query drm device` 等警告通常可忽略，渲染会走软件/回退路径。
- stub 脚本需要 Python 3.10+（使用了 `bytes | None` 类型标注）。

## 2. 构建与检查

```sh
cd client
cargo check
cargo build
cargo clippy
cargo fmt --check
```

- `cargo clippy` 当前应与 `cargo check` 一样无警告。
- 项目没有自动化测试；`cargo test` 只会编译并运行 0 个测试。
- 首次构建需要网络拉取依赖；如果本机已有缓存可用 `--offline`。

## 3. 运行

```sh
cd client
cargo run
```

- 默认 URL 见 `config.toml` 的 `[connection].url`；没有配置文件时用 `ws://127.0.0.1:5172/api/ws`。
- 默认实例名 `linghe`；窗口出现在主屏右下角（`_NET_WORKAREA` 内）。
- 默认 pet 壳：启动后 passive、半透明（有合成器时）、鼠标穿透。
- `Super+M` 切换 passive/active；active 后按 Enter 发送。
- 退出：normal 壳可直接关窗；pet 壳当前没有托盘/退出按钮，需要 Ctrl+C 或结束进程。

### 配置文件

```sh
# 推荐：开发时用工作区里的配置目录，避免写 ~/.config 权限问题
XDG_CONFIG_HOME="$PWD/client/target/config" cargo run --manifest-path client/Cargo.toml
```

首次运行时不会自动创建 `config.toml`；需要自定义时手动创建。窗口状态会在退出/移动后写入同一目录。

## 4. Debug 辅助

- `YULUO_DEBUG_ACTIVE=1`：仅 debug 构建有效；跳过首次 passive，直接 active 启动，适合截图/调试输入框。release 忽略此变量。
- Slint 日志、winit 警告、MESA 警告都输出到 stderr；没有接入 tracing。
- 窗口 id/位置：

  ```sh
  DISPLAY=:0 xwininfo -root -tree | grep 'inst@inst,linghe'
  DISPLAY=:0 xwininfo -id <id> | grep -E 'Absolute|Width|Height|Depth'
  ```

- 鼠标穿透的 input shape 验证见 [x11-and-placement.md](x11-and-placement.md#3-鼠标穿透click-through)。

## 5. 没有后端时：stub WebSocket

仓库提供一个调试用 stub：[examples/stub_ws.py](examples/stub_ws.py)。

```sh
# 仓库根目录
python3 docs/client/examples/stub_ws.py
# 另一个终端
cd client
cargo run
```

stub 行为：

- 在 `127.0.0.1:5172` 接受一个或多个连接；
- 握手后发送一条 `data`：`state="run"`、`statusData={"type":"think",...}`、一个 `modules` 示例；
- 发送 4 条 `message` 事件（instance/instance/user/info）；
- 收到 `invoke("message", [text])` 后回一条 `instance` 消息 `收到：<text>`；
- 每 5 秒发 JSON `ping`，并响应 WS Ping。

它只用于 UI 联调，不模拟真实业务、鉴权、历史或模块。发送测试时输入任意文本按 Enter，应看到 `收到：...` 气泡。

也可以直接把 stub 换成真实服务端；客户端不区分来源，只看 URL。

## 6. Slint 实时预览

```sh
cd client
SLINT_LIVE_PREVIEW=1 cargo run --features slint/live-preview
```

- 修改 `.slint` 后自动重载，不重启进程；Rust 侧属性和模型保持。
- 修改属性/回调名后仍需重新构建。
- live preview 只用于开发，不要加入构建文件。
- 如果预览启动失败，先确认与正常 `cargo run` 相同的 X11 前提。

## 7. 手工验收清单

建议按下面顺序验收；命令中的 `<id>` 从 `xwininfo` 获取。

| # | 操作 | 期望 |
| --- | --- | --- |
| 1 | `cargo check && cargo build && cargo clippy` | 0 error，0 warning |
| 2 | 启动 stub + `cargo run` | 右下角出现 380×560 窗口；日志有“Instance 桌宠已启动；Super+M...” |
| 3 | `xwininfo -id <id>` | 位置在工作区右下、距边 16；Width 380、Height 560 |
| 4 | 查看 input shape | passive 应为 0 个矩形（穿透） |
| 5 | 按 `Super+M` | 出现 header/状态栏/输入框；input shape 变 1 |
| 6 | 输入 `hello` + Enter | stub 日志 `invoke message: hello`；聊天出现 `收到：hello`；输入框清空 |
| 7 | 再按 `Super+M` 或 Esc | 回到 passive；chrome 消失；穿透恢复 |
| 8 | active 后等待 15s 不操作 | 自动回到 passive |
| 9 | 向上滚轮/拖动对话 | 上滚后新消息不强制贴底；滚回底部后恢复 |
| 10 | 重启进程 | 根据 `window-state.toml` 恢复 offset |
| 11 | 建 `config.toml` 设 `pet.enabled=false` | 启动 480×640 普通窗，始终 active，无 header |
| 12 | 关掉 stub，输入并发送 | 显示“发送失败：...”并把文本恢复到输入框（草稿为空时） |
| 13 | 顶层设 `message_auto_remove = 2` 后重启，发一条消息 | 约 2s 后该行向上淡出并从列表消失；改回 0 则一直保留 |

如果系统没有物理键盘/鼠标可用 XTest 模拟；注意 XWayland 下合成事件可能被 WM 特殊处理（尤其拖拽）。

## 8. 常见故障

| 现象 | 原因/处理 |
| --- | --- |
| `Connection refused` 循环 | 后端/stub 没启动；属于预期日志，客户端会持续重连 |
| stub 启动报 `Address already in use` | 5172 已被服务端/其它进程占用；停掉占用者，或改 stub 的 `PORT` 并在 `config.toml` 改 `connection.url` |
| stub 收到连接但窗口没数据 | config 的 URL/端口不一致，或客户端连到了别的服务；看 stub 是否打印 `client (...)`，对齐 URL |
| 启动即报平台错误 | `DISPLAY` 缺失或 XWayland 不可用；本项目强制 X11 |
| 窗口完全不透明、无圆角 | 检测不到合成器（`_NET_WM_CM_S0`）；换真实 X11 合成器验证 |
| 看不到窗口但进程在跑 | 可能在屏幕外/无 WM；检查 `xwininfo` 与 `_NET_WORKAREA`；`pet.monitor` 可切换 |
| 鼠标点不到桌面 | 仍在 active，或 `click_through=false`；按 hotkey 切 passive；查 input shape |
| 被动时键盘输入被吞 | 焦点恢复失败；看 X11 日志；确认 x11rb 连接可用 |
| 热键无效 | KDE Wayland 看“KGlobalAccel 注册失败”和 `busctl --user call org.kde.kglobalaccel /component/yuluo org.kde.kglobalaccel.Component isActive`；非 KDE Wayland 仍走 X11，KWin 可能转发 Super 组合键（甚至输入 `m`） |
| Esc 无效 | hotkey 注册失败时 Esc 被禁用；或输入法消费了 Esc |
| 自动回被动不发生 | `auto_passive_secs=0`，或 hotkey 不可用（自动回被动被禁用） |
| 发送按钮不存在 | 当前工作树把按钮注释了；只能用 Enter，恢复见 maintenance |
| “Detail 窗口尚未实现” | Detail 尚未实现，点击 3s 后消失 |
| 配置保存失败 | 配置目录只读；设置 `XDG_CONFIG_HOME` 到可写目录 |
| `MESA: Failed to query drm device` / `failed to load driver: iris` | 无 GPU/驱动权限，通常不影响窗口；若渲染失败再排查 EGL |
| 修改配置不生效 | 配置只在启动时读取，需重启 |
| 消息过一会儿自己消失 | `message_auto_remove` 在生效（默认 60s），不是漏消息 | 调大秒数；`0` 关闭自动移除 |
| 消息不消失 | `message_auto_remove` 写在了 `[connection]`/`[pet]` 表之后被 TOML 归入该表，客户端忽略 | 顶层键写在第一个 `[table]` 之前，然后重启 |

## 9. 日志与调试断点

- 连接/断开：`已连接实例服务`、`实例服务断开：...`
- 数据/消息解析失败：`InstanceData 解析失败...`、`message 事件解析失败...`
- 配置/状态文件失败：`配置解析失败`、`创建配置目录失败`、`写入窗口状态失败`
- X11：`X11 连接失败，位置/焦点功能降级`
- 热键：`初始化/注册全局快捷键失败`
- 拖动：`拖动窗口失败`
- 窗口显示：`显示 Instance 窗口失败`
- 消息到期：没有日志；调试时在 `expiry.rs::expire_lines` 打点，观察行的 `deadline/leaving` 与 `now_ms()`

需要临时观察状态时，优先在 `events.rs::pump`、`events.rs::handle_instance_event`、`activation.rs::activate/passivate`、`expiry.rs::expire_lines` 加 `eprintln!`；注意不要把临时日志提交。

## 10. 工作约定

- Rust：`cargo fmt`、`cargo clippy` 保持干净。
- Slint：改完至少跑 `cargo build`；有条件用 live preview 或截图检查。仓库当前没有安装 slint-viewer/slint-lsp 的保证。
- 文档：行为变化同步 `docs/`；新增文件/模块时更新 [overview.md](overview.md) 的目录树。
- 不引入自动化测试（项目当前约定）；用第 7 节清单做手工回归。
- 不要在 tokio 任务里直接访问 Slint 类型；跨线程只传 `InstanceEvent`/命令。
- 不要把 `Rc<InstanceView>` 捕获进 Timer/回调；使用 `Weak`。
