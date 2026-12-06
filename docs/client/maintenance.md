# 维护与改动指南

本文是“要改 X，应该动哪里”的索引，以及改动时必须守住的不变量。行为细节见 [instance-window.md](instance-window.md) 与 [x11-and-placement.md](x11-and-placement.md)。

## 1. 改动前

- 先读 [overview.md](overview.md) 的线程模型：任何跨线程改动都先确认不会碰 Slint 组件。
- 先确认当前工作树：`git status`。文档最后核对时存在两处已提交后的 UI 调整（发送按钮被注释、user 气泡文字色），见 [known-limitations.md](known-limitations.md)。
- 改动后至少跑 `cargo check`、`cargo build`、`cargo clippy`、`cargo fmt --check`；UI 改动按 [development.md](development.md#7-手工验收清单) 手工验收。

## 2. 常见任务

### 2.1 改 WebSocket URL

- 默认值：`src/config.rs` 的 `ConnectionConfig::default()`。
- 用户覆盖：`<config_dir>/config.toml` 的 `[connection].url`。
- 没有运行时修改入口；改完重启。
- 相关文档：[configuration.md](configuration.md)。

### 2.2 修改全局快捷键

- 唯一实现：`src/windows/instance/mod.rs::setup_hotkey()`。
- 当前硬编码：`HotKey::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyY)`。
- 改动时要同步：
  - 启动日志“Instance 桌宠已启动；Super+Shift+Y...”；
  - README、[x11-and-placement.md](x11-and-placement.md)、[known-limitations.md](known-limitations.md)。
- 如果要做成可配置：新增 `hotkeys.toggle_pet` 配置、解析字符串到 `HotKey`、启动时注册、更新配置文档；注册失败仍要走 active 兜底。
- 注意：pump 里只处理 `HotKeyState::Pressed`；不要按 Pressed+Released 双触发（会一按一放切换两次）。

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
- 角色分组（什么时候显示标签）在 `InstanceView::append_message`，不在 Slint 文件里。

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
- Rust 的 `stick_to_bottom` 和 3 次重试：`InstanceView::append_message/on_send/pump`。
- 行数上限：`pet.max_lines`；裁剪与首行 show-role 修正在 `append_message`。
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
4. 检查 `append_message` 的 `show_role` 规则是否仍成立（info 不显示标签）。
5. 更新 [instance-protocol.md](../reference/instance-protocol.md) 的角色表。

### 2.9 新增 data 字段

1. `src/client/protocol.rs::InstanceData` 加字段（保持 `rename_all = "camelCase"`）。
2. 在 `InstanceView::apply_data` 消费；如果只存不用，记得在文档里注明。
3. 如果需要在 UI 显示：`instance-window.slint` 加属性/回调和布局。
4. 更新协议参考文档与前端契约（`protocol/base.ts` 是共同来源）。
5. 反序列化失败策略是“整条 data 失败 → 保留旧值”，新增必填字段要谨慎；优先 `#[serde(default)]`。

### 2.10 新增事件

- 事件在 wire 上是通用的 `ServerMessage::Event { path, event, args }`，不需要改 `ServerMessage`。
- 在 `InstanceView::handle_client_event` 的 `ClientEvent::Event` 分支增加 `event == "..."` 分支。
- 当前只匹配 `"message"`；新增时注意 path_key 过滤与参数解析失败日志。
- 如果事件需要跨多个 path/窗口，先补 Bus 层（见 transport 的差异章节）。

### 2.11 新增 invoke 并获取返回值

当前 `invoke` 成功结果被丢弃，只有失败 tag 回到 UI。若新功能需要返回数据：

1. `Command::Invoke` 增加 `oneshot::Sender<Result<Value, String>>`；
2. `pending` 从 `Option<tag>` 扩展为保存 tag + sender；
3. `handle_server_message` 在 `Result` 成功时发送 data，失败时发送 error；
4. UI 侧通过 `runtime.spawn` 等结果，再投递新的 `ClientEvent`（不要从 tokio 直接碰 Slint）；
5. 更新 [transport.md](transport.md)。

### 2.12 新增配置项

步骤见 [configuration.md](configuration.md) 的第 7 节。额外注意：

- 字段默认值要写进 `Default`；
- 只有确认被读取才标记为“生效”；只解析未使用要在文档里写清楚（参考 `show_in_taskbar`、`auto_reconnect`）；
- 同步 README 示例。

### 2.13 新增 Detail 窗口

现状：`on_open_detail` 只调用 `show_error("Detail 窗口尚未实现")`；`InstanceData.agent` 已保存但未使用。

最小实现路径：

1. 新建 `ui/instance-detail.slint`（或独立 Window 组件），显示 agent 路径、modules 列表；
2. 新建一个 controller（可仿 `InstanceView`），attach 同一 path；注意目前没有 Bus 引用计数，两个窗口共享 path 需要先补一层引用计数，否则一个窗口 detach 会影响另一个；
3. 把 `on_open_detail` 从错误改成创建/聚焦 Detail 窗口；
4. 如果要恢复 frontend 的 `inst@<path>@detail` 标题，用同样的 `inst@` + path_key + `@detail`；
5. 长期方案是引入设计稿的 `WindowManager`/`ViewFactory`。

### 2.14 新增通知

当前没有 `notify-rust` 依赖。触发点应在 `InstanceView::append_message` 或 `handle_client_event`：

- 条件：`role == "instance"`、当前 passive 或窗口隐藏、通知开关（需新增配置）；
- 投递放到独立线程/`spawn_blocking`，不阻塞 UI；
- 失败只日志；
- 同步 [known-limitations.md](known-limitations.md) 与配置文档。

### 2.15 新增托盘/单实例/退出入口

当前 pet 壳没有退出入口（只能 Ctrl+C/kill）。若要加托盘：

- 新增 integration 模块（ksni 或其它 StatusNotifier 实现）；
- 托盘菜单的“激活对话”应复用 `toggle()`；需要把命令安全地投递到 UI 线程；
- “退出”应保存状态后 `quit_event_loop`；
- pet 的 close 行为可继续保持隐藏，或改成按配置退出。

单实例（`single-instance`）会与“一个 WS 客户端”约束相关，需在 main 启动早期处理。

### 2.16 Wayland 支持

当前强制 X11。要支持 Wayland 需要：

- 移除 `with_x11()`，或按环境选择；
- 位置不可由客户端设置（Wayland 不允许），贴角逻辑需要重做（窗口规则/合成器协议）；
- 鼠标穿透用 Wayland input region（winit 的 `set_cursor_hittest` 在 Wayland 支持情况需验证）；
- 全局快捷键在 Wayland 下通常不可用（需 portal/DE 快捷方式）；
- 焦点 API 不同；
- 这会是一次平台层重构，不建议只用条件编译打补丁。

## 3. 不变量

改动前逐条确认：

1. **UI 线程**：Slint 组件/模型/Timer 只能在主线程操作；tokio 任务只发 `ClientEvent`。
2. **Weak**：Timer、Slint 回调、winit 事件回调都只捕获 `Weak<InstanceView>`，不要捕获 `Rc`。
3. **self_weak**：`start` 里先设置 `self_weak`，再注册回调/定时器。
4. **path_key**：发送到 UI 的 key 与 `InstanceView.path_key` 必须一致（`path.join(",")`）。
5. **tag**：只有带 `"send"` tag 的 invoke 失败会被 UI 处理；新增调用要复用/扩展 tag 机制。
6. **配置默认值**：缺文件/缺字段必须能启动；解析失败整体回退默认，不是部分合并。
7. **X11 可选**：x11rb 连接失败、winit window 未就绪、compositor 不存在都必须降级而不是 panic。
8. **窗口尺寸**：不要在 `.slint` 里写死 `Window.width/height`，否则 `set_size` 无效。
9. **模型裁剪**：追加/裁剪后要维护首行 `show-role`；`max_lines` 至少为 1（配置已 clamp 到 20）。
10. **Timer 生命周期**：重复使用的单次 Timer（auto-passive/error/save）要先 `stop()` 再 `start()`，避免多个回调叠加。
11. **发送失败**：只在草稿为空时恢复 `last_sent`，不要覆盖用户新输入。
12. **文档**：任何用户可见行为变化都要同步 `docs/` 与 README。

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
- [ ] 位置持久化没有被破坏
- [ ] README / docs 已同步
- [ ] 没有提交调试日志、临时 stub、截图

## 6. 文档同步映射

| 改了 | 同步更新 |
| --- | --- |
| 窗口状态机/交互 | `instance-window.md`、`known-limitations.md` |
| WS/协议/重连 | `transport.md`、`instance-protocol.md` |
| 配置/状态文件 | `configuration.md`、README |
| X11/热键/位置 | `x11-and-placement.md` |
| 构建/命令/调试 | `development.md` |
| 文件结构/线程模型 | `overview.md`、`docs/README.md` |
