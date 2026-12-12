# 维护与改动指南

本文是“要改 X，应该动哪里”的索引，以及改动时必须守住的不变量。行为细节见 [instance-window.md](instance-window.md) 与 [x11-and-placement.md](x11-and-placement.md)。

## 1. 改动前

- 先读 [overview.md](overview.md) 的线程模型：任何跨线程改动都先确认不会碰 Slint 组件。
- 先确认当前工作树：`git status`。文档最后核对时工作树里有未提交的模块拆分（`windows/instance/` 多文件）、消息自动移除，以及两处 UI 调整（发送按钮被注释、user 气泡文字色），见 [known-limitations.md](known-limitations.md)。
- 改动后至少跑 `cargo check`、`cargo build`、`cargo clippy`、`cargo fmt --check`；UI 改动按 [development.md](development.md#7-手工验收清单) 手工验收。

## 2. 常见任务

### 2.1 改 WebSocket URL

- 默认值：`src/config.rs` 的 `ConnectionConfig::default()`。
- 用户覆盖：`<config_dir>/config.toml` 的 `[connection].url`。
- 没有运行时修改入口；改完重启。
- 相关文档：[configuration.md](configuration.md)。

### 2.2 修改全局快捷键

- 入口：`src/windows/instance/hotkey.rs::Hotkey::setup()`（由 `lifecycle.rs::start` 调用）。两套后端：
  - KDE Wayland：`src/windows/instance/hotkey.rs`（KGlobalAccel）。
  - X11 / 其它桌面：`install_x11_handler()` + `global-hotkey` 的 XGrabKey。
- 默认键：X11 是 `HotKey::new(Some(Modifiers::SUPER), Code::KeyM)`；KGlobalAccel 是 `0x1000004D`（Meta+M），组件固定为 `yuluo/toggle_pet`。
- KDE Wayland：
  - `setShortcut(..., SetPresent)`；首次使用 Super+M，之后 autoload `~/.config/kglobalshortcutsrc` 的 `[yuluo] toggle_pet`，用户可在系统设置里改键。
  - 后台线程监听 `globalShortcutPressed`，经 `slint::invoke_from_event_loop` 触发 `hotkey-toggle`。
  - 正常 Drop 与 SIGINT/SIGTERM/SIGHUP 会 `setInactive`；SIGKILL 不清理，重启应用或手动清理。
  - 调试：`busctl --user call org.kde.kglobalaccel /component/yuluo org.kde.kglobalaccel.Component isActive`；`busctl --user call org.kde.kglobalaccel /kglobalaccel org.kde.KGlobalAccel shortcut as 4 yuluo toggle_pet Yuluo '切换桌宠'`。
- X11：事件走 `GlobalHotKeyEvent::set_event_handler`，回调在 `global-hotkey` 的 X11 线程执行，必须经 `Weak<InstanceWindow>::upgrade_in_event_loop` 回 UI 线程，再触发 Slint 的 `hotkey-toggle`（`callbacks.rs::register_callbacks` 里接到 `activation.rs::toggle()`）。
- X11 的 `set_event_handler` 是进程级且只能生效一次；调用后 `GlobalHotKeyEvent::receiver()` 不再收到事件。以后若要多实例/多热键，改为按 `event.id` 路由。
- 改动时要同步：
  - 启动日志“Instance 桌宠已启动；Super+M 激活/收起对话”；
  - [x11-and-placement.md](x11-and-placement.md)、[instance-window.md](instance-window.md)（callback 表）、[known-limitations.md](known-limitations.md)。
- 如果要做成可配置：新增 `hotkeys.toggle_pet` 配置、解析字符串到 `HotKey`、启动时注册、更新配置文档；注册失败仍要走 active 兜底。KDE 下用户改键已经由 KGlobalAccel 负责。
- 注意：只处理 `Pressed`；不要按 Pressed+Released 双触发（会一按一放切换两次）。

### 2.3 改 pet 尺寸、位置、透明度

| 想改 | 位置 |
| --- | --- |
| 默认宽高/边距 | `src/config.rs::PetConfig::default()`（width/height/margin） |
| 被动透明度 | `PetConfig::passive_opacity` → `InstanceView::new` 的 `set_passive_opacity` → `instance-window.slint` 背景 alpha |
| normal 尺寸 | `InstanceView::new` 中 `(480.0, 640.0)` |
| 贴角公式 | `placement::pet_position()` |
| 新配置校验 | `Config::validate()` 与 [configuration.md](configuration.md) |

注意：`passive_opacity` 只在 compositing=true 时生效；无合成器时卡片固定不透明。Slint 文件里不要重新加 `width/height` 常量，否则会覆盖 `set_size`。

### 2.4 改颜色、字号、气泡样式

- 设计 token：`ui/theme.slint`。
- 卡片/透明度/圆角：`ui/instance/instance-window.slint`。
- 角色标签、气泡、info：`ui/instance/message-row.slint`。
- 状态栏：`ui/instance/status-bar.slint`。
- 输入框：`ui/instance/composer.slint`。
- 角色分组（什么时候显示标签）在 `events.rs::append_message` 与 `expiry.rs::fix_show_role`，不在 Slint 文件里。

当前 user 气泡文字色是 `Theme.text`；若要与 frontend 对齐，改成 `Theme.text-inverse`（frontend 用 `--color-text-inverse`）。

### 2.5 恢复发送按钮

当前 `ui/instance/composer.slint` 中 `send-button` 整块被注释，所以只能 Enter 发送。恢复步骤：

1. 取消 `HorizontalLayout` 内 `send-button := Rectangle { ... }` 整块的注释；
2. 保持它在 `input-area` 之后（右侧）；
3. 不需要改 Rust：`Composer.send` 回调和 `InstanceView::on_send` 已经存在；
4. 跑 `cargo build`，确认 60×32 按钮显示，点击发送生效；
5. 更新 [known-limitations.md](known-limitations.md) 与 README 的“发送按钮”描述。

如果不想恢复按钮，至少同步 README，避免继续声称有按钮。

### 2.6 改滚动/贴底行为

- at-bottom 阈值：`ui/instance/conversation.slint` 的 `< 50px`。
- 贴底函数：同文件的 `scroll-to-bottom()`。
- 用户滚动上报：`flicked => { activity; scroll-position(at-bottom) }`。
- Rust 的 `stick_to_bottom` 和 3 次重试：`events.rs::append_message/on_send/pump`，以及 `expiry.rs::expire_lines`（到期删行后也会安排贴底）。
- 行数上限：`pet.max_lines`；裁剪与首行 show-role 修正在 `append_message`/`fix_show_role`。
- 若未来换 `ListView`：需要重做贴底（`ensure-row-visible`）并重新验证“用户上滚不打扰”。

### 2.7 新增/修改状态栏字段

- 数据来源：`InstanceData.status_data`（`src/client/protocol.rs`）。
- 映射：`InstanceView::apply_data`（`running`、`status-type`、`status-message`）。
- 展示：`ui/instance/status-bar.slint`。
- 如果要显示 `meta`/`agent`：先加 Slint 属性/结构，再在 `apply_data` 赋值；同时更新 [instance-protocol.md](../reference/instance-protocol.md)。
- 不要每帧重设整个模型；只改变化属性。

### 2.8 新增消息角色

1. `ui/models.slint` 的 `InstanceRole` 增加变体（或确认 unknown 走 `Other`）。
2. `src/windows/instance/model.rs::role_for` 增加映射。
3. `ui/instance/message-row.slint` 增加对应的对齐/颜色/是否显示标签。
4. 检查 `events.rs::append_message` 与 `expiry.rs::fix_show_role` 的规则是否仍成立（info 不显示标签）。
5. 更新 [instance-protocol.md](../reference/instance-protocol.md) 的角色表。

### 2.9 新增 data 字段

1. `src/client/protocol.rs::InstanceData` 加字段（保持 `rename_all = "camelCase"`）。
2. 在 `events.rs::apply_data` 消费；如果只存不用，记得在文档里注明。
3. 如果需要在 UI 显示：`instance-window.slint` 加属性/回调和布局。
4. 更新协议参考文档与前端契约（`protocol/base.ts` 是共同来源）。
5. 反序列化失败策略是“整条 data 失败 → 保留旧值”，新增必填字段要谨慎；优先 `#[serde(default)]`。

### 2.10 新增事件

- 事件在 wire 上是通用的 `ServerMessage::Event { path, event, args }`，不需要改 `ServerMessage`。
- 在 `lifecycle.rs::new` 里用 `bus.on("事件名", ...)` 注册监听，解析参数后投递新的 `InstanceEvent`，再在 `events.rs::handle_instance_event` 里处理。
- 当前只监听 `"message"`；新增时注意参数解析失败日志与 UI 线程边界。
- 如果事件属于其它 path/窗口，为它 attach 一个新的 `ClientBus`（见 transport 与 client-api）。

### 2.11 新增 invoke

直接用 `bus.invoke("method", args)`，在 tokio runtime 上 await `InvokeFuture`：成功得到 `Value`，失败得到 `Err(String)`。参考实现：`events.rs::on_send`。

- 需要 UI 提示时，把结果包成新的 `InstanceEvent` 投递回 UI（不要从 tokio 直接碰 Slint）；
- 只关心失败提示时，用 `invoke_tagged` + `on_invoke_error`；
- 新方法/字段的协议变更同步 [transport.md](transport.md) 与 [instance-protocol.md](../reference/instance-protocol.md)。

### 2.12 新增配置项

步骤见 [configuration.md](configuration.md) 的第 7 节。额外注意：

- 字段默认值要写进 `Default`；顶层字段要加到手写的 `Config::default()`；
- 只有确认被读取才标记为“生效”；只解析未使用要在文档里写清楚（参考 `show_in_taskbar`、`auto_reconnect`）；
- 同步 README 示例。

### 2.13 新增 Detail 窗口

现状：`on_open_detail` 只调用 `show_error("Detail 窗口尚未实现")`；`InstanceData.agent` 已保存但未使用。

最小实现路径：

1. 新建 `ui/instance-detail.slint`（或独立 Window 组件），显示 agent 路径、modules 列表；
2. 新建一个 controller（可仿 `InstanceView`），用 `client.attach` 拿到自己的 `ClientBus`；引用计数保证两个窗口共享订阅，最后一个 Bus 释放时才 detach；
3. 把 `on_open_detail` 从错误改成创建/聚焦 Detail 窗口；
4. 如果要恢复 frontend 的 `inst@<path>@detail` 标题，用同样的 `inst@` + path_key + `@detail`；
5. 长期方案是引入设计稿的 `WindowManager`/`ViewFactory`。

### 2.14 新增通知

当前没有 `notify-rust` 依赖。触发点应在 `events.rs::append_message` 或 `handle_instance_event`：

- 条件：`role == "instance"`、当前 passive 或窗口隐藏、通知开关（需新增配置）；
- 投递放到独立线程/`spawn_blocking`，不阻塞 UI；
- 失败只日志；
- 同步 [known-limitations.md](known-limitations.md) 与配置文档。

### 2.15 托盘 / 多窗口 / 退出入口

托盘已实现（`src/tray/` + `ui/tray/tray.slint`）：

- 用 Slint 1.19 的 `SystemTrayIcon`（启用 `slint` 的 `system-tray` feature，Linux 下是 ksni/StatusNotifierItem），图标由 `icon.rs` 用 resvg 渲染 `icon.svg`；
- 菜单是声明式 `Menu`，`实例` 子菜单用 `for name in instances` 绑定 `VecModel<SharedString>`，模型更新后原生菜单自动重建；
- 菜单回调在 `App::create_tray` 里接线：`open_instance` / `open_config` / `quit`；
- `App::open_instance` 复用同一实例的窗口（`show_and_focus`），配置窗口同理；
- “退出”走 `App::quit()`：保存桌宠 offset → `client.close()` → `quit_event_loop`。

要新增托盘条目：改 `ui/tray/tray.slint` 的 `Menu`，加 callback，再在 `App::create_tray` 里接线。
单实例（`single-instance`）仍未实现，会与“一个 WS 客户端”约束相关，需在 main 启动早期处理。

### 2.16 Wayland 支持

当前强制 X11。要支持 Wayland 需要：

- 移除 `with_x11()`，或按环境选择；
- 位置不可由客户端设置（Wayland 不允许），贴角逻辑需要重做（窗口规则/合成器协议）；
- 鼠标穿透用 Wayland input region（winit 的 `set_cursor_hittest` 在 Wayland 支持情况需验证）；
- 全局快捷键：KDE Wayland 已单独走 KGlobalAccel（`hotkey.rs`，窗口仍是 XWayland）；原生 Wayland 窗口仍需 portal/DE 快捷方式；
- 焦点 API 不同；
- 这会是一次平台层重构，不建议只用条件编译打补丁。

### 2.17 改消息自动移除与淡出

- 开关与秒数：`Config::pet.message_auto_remove`（默认 60，`0` = 关闭，clamp ≤ 86400）。
- 计时：`expiry.rs::new_deadline()` 在 append 时写入 `ConversationLine.deadline`；`expire_lines()` 由 33ms `pump` 每帧调用。
- 淡出：`ui/instance/message-row.slint` 的 `content`（`y`/`opacity` + `animate 220ms`）；到点先置 `leaving = true`，240ms 后在 Rust 侧删行。
- 删行后补角色标签：`expiry.rs::fix_show_role(index)`，同时服务 `max_lines` 裁剪。
- 想改停留时长只改配置；想改动画要同时改 `.slint` 的 220ms 与 `expiry::FADE_OUT_MS`（240ms），否则会在动画结束前/后删行。
- 关掉自动移除：`message_auto_remove = 0`（`deadline` 写 0，`expire_lines` 直接跳过）。
- 同步：[instance-window.md §5.1](instance-window.md#51-消息自动移除)、[configuration.md](configuration.md)、README。

## 3. 不变量

改动前逐条确认：

1. **UI 线程**：Slint 组件/模型/Timer 只能在主线程操作；tokio 任务只发 `InstanceEvent`。
2. **Weak**：Timer、Slint 回调、winit 事件回调都只捕获 `Weak<InstanceView>`，不要捕获 `Rc`。
3. **self_weak**：`start` 里先设置 `self_weak`，再注册回调/定时器。
4. **path_key**：`ClientBus` 内部用 `path.join(",")` 作为订阅身份；路径元素不要包含逗号。
5. **错误回传**：`InstanceView::on_send` 通过 `InvokeFuture` 的 `Err` 投递 `SendError`；tag 只用于额外的失败提示（`invoke_tagged` + `on_invoke_error`）。
6. **配置默认值**：缺文件/缺字段必须能启动；解析失败整体回退默认，不是部分合并。
7. **X11 可选**：x11rb 连接失败、winit window 未就绪、compositor 不存在都必须降级而不是 panic。
8. **窗口尺寸**：不要在 `.slint` 里写死 `Window.width/height`，否则 `set_size` 无效。
9. **模型裁剪**：追加、`max_lines` 裁剪、到期删行后都要调用 `expiry.rs::fix_show_role` 维护标签；`max_lines` 至少为 1（配置已 clamp 到 20）。
10. **Timer 生命周期**：重复使用的单次 Timer（auto-passive/error/save）要先 `stop()` 再 `start()`，避免多个回调叠加。
11. **发送失败**：只在草稿为空时恢复 `last_sent`，不要覆盖用户新输入。
12. **文档**：任何用户可见行为变化都要同步 `docs/` 与 README。
13. **消息 deadline**：`ConversationLine.deadline` 用 `epoch` 单调毫秒 + wrapping 比较；0 表示永不移除；淡出动画时长与 `expiry::FADE_OUT_MS` 必须匹配，否则动画会被提前截断或留下空行。

## 4. 调试建议

- 先看 stderr：连接、解析、X11、热键、拖动、窗口显示都有日志。
- 事件延迟/丢失：确认 pump Timer（33ms）在跑；确认 path_key。
- 数据不更新：确认服务端发的是 `data` 且 path 完全一致；看 `InstanceData 解析失败`。
- 消息不显示：确认 `event == "message"` 且 `args[0]` 有 role/content；看解析日志。
- 贴底异常：看 `stick_to_bottom`、3 次重试、`flicked` 上报。
- 穿透异常：查 XShape input shape（x11 文档）。
- 位置异常：查 `_NET_WORKAREA`、monitor、scale factor。
- 热键异常：确认注册日志；XWayland 下可能被 WM 抢占。

临时调试可以直接在关键路径加 `eprintln!`，但提交前删除。没有 tracing subscriber。

## 5. Review 清单

- [ ] `cargo fmt --check`、`cargo clippy` 干净
- [ ] `cargo build` 成功
- [ ] 没有在 tokio 线程碰 Slint
- [ ] Timer/回调使用 Weak
- [ ] 新增/修改配置有默认值与文档
- [ ] 新增协议字段/事件同步了 reference 文档
- [ ] passive/active、点击穿透、焦点恢复、自动回被动仍正常
- [ ] 发送失败仍恢复草稿
- [ ] 消息自动移除（`message_auto_remove`）与淡出动画时长一致
- [ ] 位置持久化没有被破坏
- [ ] 托盘菜单（实例/配置/退出）仍能工作
- [ ] 关闭普通窗口后能从托盘重新打开
- [ ] 配置界面保存后 `config.toml` 完整、非法值有提示
- [ ] README / docs 已同步
- [ ] 没有提交调试日志、临时 stub、截图

## 6. 文档同步映射

| 改了 | 同步更新 |
| --- | --- |
| 窗口状态机/交互 | `instance-window.md`、`known-limitations.md` |
| 消息列表/自动移除 | `instance-window.md`（§5/§5.1）、`configuration.md`、`known-limitations.md` |
| WS/协议/重连 | `transport.md`、`instance-protocol.md` |
| 配置/状态文件 | `configuration.md`、README |
| 托盘/窗口注册表 | `overview.md`、`known-limitations.md` |
| X11/热键/位置 | `x11-and-placement.md` |
| 构建/命令/调试 | `development.md` |
| 文件结构/线程模型 | `overview.md`、`docs/README.md` |
