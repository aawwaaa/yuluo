# 未实现项、技术债与风险

本文是当前实现的“诚实清单”。行为说明见 [instance-window.md](instance-window.md)，计划中的完整方案见 `client/client-rust-slint-plan.md`（其顶部也有状态说明）。

## 1. 已具备的能力

- 托盘图标与原生菜单（`实例` 子菜单 / `配置` / `退出`），图标来自 `client/icon.svg`；
- 配置界面：左栏配置组、右栏字段（文本框 / 勾选框），读改写回 `config.toml`；
- 实例列表来自 `["inst"]`；从托盘打开普通 Instance 窗口，同一实例重复打开只聚焦；
- Instance 窗口 pet/normal 两种壳；
- WS 连接、`ClientBus`（attach/detach、引用计数、data/事件/invoke/func）、data/message 事件、重连、心跳；
- 消息模型/角色分组/气泡/info/自动贴底/裁剪；
- 消息到期自动移除：`message_auto_remove`（默认 60s，`0` 关闭）到期向上淡出并删除；
- 被动/激活状态机、全局热键、Esc、15s 自动回被动；
- X11 贴角、跨桌面（`_NET_WM_DESKTOP`）、鼠标穿透、焦点恢复、合成器检测降级；
- 配置与窗口 offset 持久化；
- 用 stub 和真实窗口做过手工验证（见 development.md）。

## 2. 当前工作树备注（2026-12-12）

提交 `127a989 client: instance` 之后，工作树里有这些未提交改动：

1. `client/src/windows/instance/` 按职能拆成多个文件：`mod.rs` 只留 `InstanceView` 结构体/字段与 `InstanceEvent`，实现在 `lifecycle.rs`、`callbacks.rs`、`window.rs`、`events.rs`、`expiry.rs`、`activation.rs`。拆分只搬家，行为不变；文档里的文件路径已按新结构更新。
2. 新增消息自动移除：`[pet]` 的 `message_auto_remove`（默认 60s，`0` 关闭），到期向上淡出后删除；`ConversationLine` 因此多了 `deadline`/`leaving`，见 [instance-window.md §5.1](instance-window.md#51-消息自动移除)。
3. `client/ui/instance/composer.slint` 的 `send-button` 整块被注释：
   - UI 上没有“发送”按钮，只能按 Enter 发送；
   - 回调与 Rust 逻辑仍然存在，恢复方法见 [maintenance.md](maintenance.md#25-恢复发送按钮)；
   - `client/README.md` 仍写着“发送按钮”，与当前 UI 不一致。
4. `client/ui/instance/message-row.slint` 的 user 气泡文字色从 `Theme.text-inverse` 改为 `Theme.text`：
   - 当前是浅色字配主色渐变背景；
   - frontend 的 `.role-user .bubble` 用的是 `--color-text-inverse`（深色字）；
   - 若要求与 frontend 完全一致，需要改回去。

文档按这些实际状态描述。提交代码前请决定 UI 问题保留/恢复，并同步 README 与本文。

## 3. 功能缺口

| 缺口 | 当前行为 | 影响 | 备注 |
| --- | --- | --- | --- |
| Detail 窗口 | 点击 Detail 只显示 3s 错误“Detail 窗口尚未实现” | 无法查看 modules/agent | `InstanceData.agent/modules` 已解析但未用 |
| 模块 UI | 主窗口不渲染 modules | 与 frontend 当前空模块行为一致，但功能缺失 | 需要模块注册/窗口 |
| 通知 | 没有通知投递 | 被动时新 instance 消息无桌面提醒 | 设计稿的 §7.13 未实现 |
| 单实例 | 未实现 | 多次启动会创建多个进程/连接（多个托盘图标） | 依赖 `single-instance`，当前无依赖 |
| 托盘左键激活桌宠 | KDE 在有菜单时左键直接弹原生菜单，不会给应用 Activate | 左键是“打开菜单”而不是“激活桌宠” | 平台行为；`clicked` 只在宿主发送 Activate 时触发 |
| 配置热重载 | 保存后只写文件，已打开的窗口/桌宠不重建 | 改桌宠尺寸/透明度等要重启进程 | 见 configuration.md |
| 多视图 WindowManager | 没有 `View`/`ViewFactory`/inventory | 只能显示 Instance | 设计稿的大部分架构未落地 |
| normal 窗口几何持久化 | 只保存 pet offset | normal 重启后位置/大小丢失 | 设计稿有 `window-state.instance.*` |
| 任务栏 hint | `pet.show_in_taskbar` 只解析，不生效 | 桌宠仍会出现在任务栏/alt-tab | `_NET_WM_DESKTOP = 0xFFFFFFFF` 已实现（跨桌面），`_NET_WM_STATE_SKIP_TASKBAR` 未实现 |
| Wayland 原生 | 强制 X11 | 纯 Wayland 无法启动 | 设计稿声称 v1 X11，但依赖 XWayland |
| 全局快捷键（非 KDE Wayland） | 仍走 X11 XGrabKey | KWin 会把带修饰键的组合也发给焦点 Wayland 应用，可能输入 `m` | KGlobalAccel 仅 KDE；其它 Wayland 需要 GlobalShortcuts portal |
| 全局快捷键（KDE Wayland） | KGlobalAccel 会持久化 `[yuluo]` 快捷键 | 崩溃/SIGKILL 后快捷键可能仍被 KWin 抓住 | 正常退出与 SIGINT/SIGTERM/SIGHUP 会 `setInactive`；重启应用可恢复 |
| `auto_reconnect` | 只解析，不生效 | 无法关闭自动重连 | 客户端总是重连 |
| 通知/设置等配置 | 未实现 | `config.toml` 只有 connection/pet | 见 configuration.md |

## 4. 技术债

| 项 | 位置 | 说明 |
| --- | --- | --- |
| 单 path UI | `InstanceView` 只 attach 一个 path | 多窗口/多实例需要各自的 controller；`ClientBus` 本身已支持多 path |
| path_key 用逗号拼接 | `protocol::path_key` | 路径元素含逗号会冲突；frontend 用 JSON |
| 33ms 轮询 | `events.rs::start_pump_timer/pump` | 消息最多延迟 33ms；空闲也在跑 Timer；每 tick 还会线性遍历 `lines` 检查到期 |
| 无虚拟化 | `Conversation` 的 `Flickable` | 行数大时布局成本线性增长；靠 `max_lines` 限制 |
| 无自动化测试 | 全仓库 | 手工验收为主 |
| 无日志框架 | 全仓库 `eprintln!` | 没有级别/目标/结构化字段 |
| 配置只读一次 | `Config::load` | 没有热重载 |
| 无配置部分合并 | 解析失败回退全部默认 | 一个拼写错误会丢掉其他有效字段 |
| 无 TLS/鉴权 | `tokio-tungstenite` 默认 | 只支持 `ws://`，没有 header/token 注入 |
| 无历史/重放 | `events.rs::append_message` 只追加进程内模型 | 重连/重启看不到旧消息；到期即删，也没有“撤回/恢复” |
| 无消息 markdown | `TextInput`/Text 纯文本 | 链接、代码块不渲染 |
| 无附件/图片 | 协议 `message` 只有 role/content | 与 Instance 协议一致 |
| 无最小/最大尺寸约束 | 窗口 `set_size` 后交给 WM | normal 可能被缩得很小 |
| `meta`/`agent` 未使用 | `InstanceData` | 为 Detail 预留 |
| 无 monitor 热插拔监听 | 只在 Resized/ScaleFactorChanged 重算 | 拔插显示器后可能位置不对，重启最稳 |
| 淡出时长两处常量 | `expiry.rs` + `ui/instance/message-row.slint` | 220ms 动画与 240ms 删除阈值靠手工保持一致；改一处忘另一处会截断动画或留下空行 |
| 无字体打包 | `ui/theme.slint` | 等宽标签依赖系统字体 |
| 无无障碍适配 | Slint 组件 | 未设置 accessible 角色/文本 |

## 5. 平台与运行时风险

| 风险 | 影响 | 现有应对/备注 |
| --- | --- | --- |
| 强制 X11 | 纯 Wayland 启动失败 | 文档明确；XWayland 可用即可 |
| XWayland 无合成器 | 卡片不透明、无圆角，`passive_opacity` 无效 | 检测 `_NET_WM_CM_S0`，静默降级；真实 X11 验证 |
| WM 忽略 EWMH | 拖动/置顶不工作 | 无手动拖动兜底；失败时日志 |
| XWayland 合成输入 | 自动化拖拽测试不可靠 | 真实 X11 手工验证 |
| 全局热键被占用 | 无法切换被动/激活 | 注册失败则以 active 启动，Esc/自动回被动禁用 |
| 焦点恢复失败 | 被动时键盘可能被吞 | best-effort；必要时手动点其他窗口 |
| 多显示器/缩放 | 贴角偏差 | 只处理全局 scale factor；`pet.monitor` 选显示器 |
| `unstable-winit-030` | Slint 升级可能破坏 winit 接入 | Cargo 锁 `1.19`；升级需重跑手工验收 |
| glibc/EGL/GPU | 启动时 MESA/EGL 警告 | 通常回退软件渲染；若窗口不显示再查驱动 |
| 配置目录只读 | 位置不保存 | 日志提示；设置 `XDG_CONFIG_HOME` |

## 6. 已知行为细节（不是 bug，但容易误解）

- pet 启动后默认 passive；没有鼠标交互入口，必须用 `Super+M` 激活。KDE Wayland 走 KGlobalAccel；其它 Wayland 仍可能把 `m` 透给焦点应用（见 §3）。如果热键注册失败，会直接 active 启动。
- passive 时窗口仍显示且仍置顶；透明/穿透由 compositor/hittest 控制。
- Esc 只在 active 且 hotkey 可用时生效；输入法可能先消费 Esc。
- 发送允许空字符串（与 frontend 一致）。
- 发送失败只在草稿为空时恢复上次文本。
- Detail 的错误提示 3 秒后自动消失。
- normal 壳的 `pet.width/height` 被忽略，固定 480×640。
- 普通窗口壳关闭只销毁该窗口（从注册表摘掉），进程继续跑；pet 壳关闭只隐藏，可从托盘重新激活。
- 退出应用走托盘菜单的 `退出`；窗口的关闭按钮不会退出进程。
- **隐藏与 active 不是独立状态**：WM close 只隐藏，不修改 active、不停止自动回被动 Timer；从 active 隐藏后按热键会 show + passivate，从 passive 隐藏后才会 show + activate。若要统一恢复策略，需要改 `on_close_requested/toggle`。
- 任务栏 hint 未实现，桌宠可能出现在任务栏/alt-tab；跨桌面已通过 `_NET_WM_DESKTOP = 0xFFFFFFFF` 实现。
- 消息在 `message_auto_remove` 秒后消失（默认 60s，`0` 关闭）；`max_lines` 裁剪是立即删除、不播淡出。
- `deadline` 是进程启动后的单调毫秒（i32，约 24.8 天环绕一次）；重启/重连不会恢复旧消息计时，模型本来就是进程内的。
- 淡出动画 220ms、删行阈值 240ms，肉眼上消息在“到点后约 0.24s”彻底消失。

## 7. 建议路线

### P0（先让现状自洽）

1. 决定发送按钮去留：恢复或删除注释，并同步 README。
2. 决定 user 气泡文字色，与 frontend 对齐或记录设计差异。
3. 在真实 X11 会话验证拖动/置顶/合成器/焦点，而不是只看 XWayland。
4. 补任务栏 hint 或删除 `show_in_taskbar` 配置，避免“看起来支持”。
5. 更新 README 的“发送按钮”和“当前实现”描述。

### P1（补齐 Instance 周边）

1. Detail 窗口 + modules 展示（复用 `ClientBus` 的 path 共享即可）。
2. 通知投递（notify-rust 或 DBus）。
3. normal 窗口几何持久化。
4. 可配置热键 / 关闭自动回被动。
5. 配置热重载（保存后不必重启进程）。

### P2（架构扩展）

1. 引入 `WindowManager`/`ViewFactory`/inventory，支持 Dashboard 等视图。
2. 多 path / 多 controller 订阅（`ClientBus` 已支持）。
3. token 流式消息与有界通道。
4. `ListView` 虚拟化；token 流（若未来接入 AgentSession）。
5. Wayland 原生支持（需要平台层重构）。
6. 自动化测试：协议序列化、placement 纯函数、model 角色分组、WS 重连。
