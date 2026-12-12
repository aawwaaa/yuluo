# Instance 窗口实现

本文描述 `client/` 中 Instance 窗口的实际行为。协议字段与事件语义见 [instance-protocol.md](../reference/instance-protocol.md)，平台细节见 [x11-and-placement.md](x11-and-placement.md)。

## 1. 两种窗口壳

代码位置：`src/windows/instance/lifecycle.rs` 的 `InstanceView::new/start`（结构体与字段在 `mod.rs`）；Slint 根组件在 `ui/instance/instance-window.slint`。

| 维度 | pet shell | normal shell |
| --- | --- | --- |
| 开关 | `pet.enabled = true`（默认） | `pet.enabled = false` |
| Slint 属性 | `pet: true` | `pet: false` |
| 系统边框 | 无（`no-frame: true`，Slint 自绘卡片） | 有（原生装饰） |
| 置顶 | `always-on-top: true` | 否 |
| 背景 | `Window.background: transparent`，卡片用 alpha | 窗口透明，但卡片不透明（radius 0） |
| 尺寸 | `pet.width × pet.height`（默认 380×560，逻辑像素） | 固定 480×640；未设置 min/max 约束 |
| 位置 | 右下角贴角 + offset | 不主动定位，交给 WM；不持久化几何 |
| 被动/激活 | 两态，默认 passive | 始终 active；无被动逻辑 |
| 鼠标命中 | passive 时关闭（可配置关闭穿透） | 始终开启 |
| 关闭按钮行为 | 隐藏窗口，进程继续 | 退出 Slint 事件循环，进程结束 |
| 自动回被动 | 支持（15s / Esc） | 不启用 |
| 标题 | `inst@inst,linghe`（`inst@` + path.join(",")） | 同左 |
| chrome | passive 只有对话；active 显示 24px header、状态栏、输入区 | 始终显示状态栏、输入区，不画 header |

当前没有多 Instance 窗口分发：一个进程只创建一个 Instance，path 由 `pet.pinned_instance` 决定。设计稿里的 `WindowManager` 尚未实现。

### 尺寸与标题的细节

- 窗口尺寸由 Rust 在 `show()` 之前 `Window::set_size(LogicalSize)` 设置；Slint 文件里故意不再写 `width/height` 常量，避免覆盖运行时尺寸。
- 标题为 `format!("inst@{path_key}")`，所以默认是 `inst@inst,linghe`。这与 frontend 的数组字符串化行为一致。
- pet 的圆角/透明只在 `compositing == true` 时使用；检测不到合成器时使用不透明 `Theme.bg` 和 0 圆角（见 x11 文档）。

## 2. Slint 组件树

```text
InstanceWindow (Window)
└─ FocusScope                       // Esc 冒泡出口
   └─ Rectangle (card)
      └─ VerticalLayout
         ├─ header (仅 pet && active)
         │  ├─ Text (title-text)
         │  └─ TouchArea → callback drag-window
         ├─ Conversation
         │  └─ Flickable
         │     └─ VerticalLayout
         │        └─ MessageRow × N
         ├─ StatusBar (active || !pet)
         ├─ Composer (active || !pet)
         └─ Rectangle (error-text 非空时，高 24px)
```

| 文件 | 关键内容 |
| --- | --- |
| `ui/instance/instance-window.slint` | Window 属性、Esc、card alpha/圆角、header、布局、公共函数 |
| `ui/instance/conversation.slint` | `Flickable`、`at-bottom` 计算、贴底函数、`scroll-position` 回调 |
| `ui/instance/message-row.slint` | 角色标签、气泡宽度/颜色、info 行、到期淡出动画 |
| `ui/instance/status-bar.slint` | Idle/Run 标签、statusData、Detail 点击 |
| `ui/instance/composer.slint` | 暗色 TextInput、占位符、Enter 发送、当前被注释的发送按钮 |
| `ui/theme.slint` | 颜色/字号/间距/圆角 token |
| `ui/models.slint` | `InstanceRole`、`ConversationLine` |

## 3. 对外属性与回调

`InstanceWindow` 由 Rust 通过 `include_modules!` 生成访问器。

| 成员 | 方向 | 类型 | 说明 |
| --- | --- | --- | --- |
| `pet` | in | bool | 壳类型；创建前设置 |
| `active` | in | bool | 激活态；normal 固定 true |
| `compositing` | in | bool | 是否有合成器；决定 alpha/圆角 |
| `passive-opacity` | in | float | 被动卡片背景 alpha，来自配置 |
| `lines` | in | `[ConversationLine]` | Rust 侧 `VecModel` |
| `running` | in | bool | `InstanceData.state != "idle"` |
| `status-type` / `status-message` | in | string | `statusData` 映射；null 时为空串 |
| `draft` | in-out | string | 输入框内容 |
| `error-text` | in | string | 错误行；非空显示，3s 后清空 |
| `title-text` | in | string | WM 标题/header 文本 |
| `send` | callback | — | Enter 或（恢复后的）按钮触发 |
| `drag-window` | callback | — | header 按下，Rust 调 winit `drag_window` |
| `open-detail` | callback | — | Detail 点击；当前只显示“尚未实现”错误 |
| `activity` | callback | — | 输入/滚动活动，重置自动回被动计时 |
| `request-passive` | callback | — | Esc；Rust 侧还有 hotkey 可用性守卫 |
| `hotkey-toggle` | callback | — | Rust 收到全局热键后经 `invoke_hotkey_toggle()` 触发，转发到 `toggle()` |
| `scroll-position(bool)` | callback | — | 用户滚动后报告是否贴底 |

公共函数（Rust 用 `invoke_*` 调用）：

- `focus-input()` → `Composer.focus-input()` → `TextInput.focus()`
- `clear-input-focus()` → `TextInput.clear-focus()`
- `scroll-to-bottom()` → `Conversation.scroll-to-bottom()`

## 4. 视觉规格

颜色/字号来自 `ui/theme.slint`，尽量对应 `frontend/src/index.css` 与 `Instance.css`。

| 元素 | 实际值 |
| --- | --- |
| 卡片背景 | `#0f172a`；pet passive 且 compositing 时 `with-alpha(passive-opacity)` |
| 卡片边框 | pet: 1px `#334155`；normal: 0 |
| 卡片圆角 | pet + compositing: 3px；否则 0 |
| 文本 | 主 `#f1f5f9`，muted `#64748b`，secondary `#94a3b8` |
| 主色 | `#6366f1`，dark `#4f46e5`，light `#818cf8` |
| 角色标签 | 12px，muted，气泡上方；仅 `show-role` 为真时显示 |
| 气泡 | `padding: 6px`，`border-radius: 3px`，14px 文本，`wrap: word-wrap` |
| user 气泡 | 135° 主色渐变，无边框；文字**当前为 `Theme.text`（浅色）** |
| instance/other 气泡 | `#1e293b` + 1px `#334155`，浅色文字 |
| info 行 | 12px、muted、无气泡、全宽 |
| 列表 | 8px 内边距、6px 行距、卡片 85% 最大宽度 |
| header | 24px，仅 pet && active；标题 12px muted，左侧 8px |
| 状态栏 | 24px；tag 18px；Detail 右侧 |
| 输入区 | 48px；输入框 32px；按钮（若恢复）60×32 |

注意：`message-row.slint` 中 user 气泡文字色近期从 `Theme.text-inverse` 改成了 `Theme.text`，与 frontend 的深色反白不同；这是当前工作树的实际状态，不是文档遗漏。

## 5. 消息模型与渲染

Slint 模型由 `ui/models.slint` 定义：

```slint
export enum InstanceRole { user, instance, info, other }

export struct ConversationLine {
    role: InstanceRole,
    label: string,
    content: string,
    show-role: bool,
    // UI 内部字段，不上协议：deadline 是单调时钟毫秒（0 = 永不移除），leaving 表示正在淡出。
    deadline: int,
    leaving: bool,
}
```

Rust 转换在 `src/windows/instance/model.rs`：

1. `"user"` → `User`；`"instance"` → `Instance`；`"info"` → `Info`；其余 → `Other`。
2. `label` 保留原始 role 字符串（未知角色显示原样）。
3. `content` 只做 `\r\n` / `\r` → `\n`；不解析 Markdown，不支持图片/附件。
4. `show-role = role != Info && (是第一行 || 上一行 role != 当前 role)`。
5. 空 content 仍生成一个空气泡（与 frontend 一致）。
6. `deadline = now + message_auto_remove * 1000`（`0` = 不移除，见 §5.1），`leaving = false`。

追加逻辑（`InstanceView::append_message`，实现在 `events.rs`）：

- 先根据模型最后一行计算 `show-role`，再用 `model::make_line(message, show_role, self.new_deadline())` push。
- 如果超过 `pet.max_lines`，从头部删除；删除后调用 `fix_show_role(0)`，把新的首行（非 info）标签补回。
- 如果 `stick_to_bottom` 为 true，标记 3 次重试贴底（见下节）。
- 如果当前 active，重置自动回被动计时。

渲染规则：

- info 行不显示角色标签，不画气泡，文字 muted、可换行。
- user 行右对齐；instance/other 左对齐；整行最多 85% 宽度。
- 气泡宽度由 `min(bubble-layout.preferred-width, root.width * 85%)` 决定；长文本靠 `word-wrap` 换行。
- 消息只追加，不能编辑/单条删除/历史重放；到期自动移除与 `max_lines` 裁剪是仅有的删除路径；重连后保留进程内已有行。
- 当前没有 “新消息提示/未读” 机制；上滚后新消息静默追加，滚回底部才恢复贴底。

已知边界：

- 没有 Markdown/链接/代码块渲染。
- 无空格长串（超长 URL 等）可能超出气泡；Slint 的 `word-wrap` 不保证任意字符断行，必要时需要在 Rust 侧插入零宽空格或做截断。
- 字体未打包，使用系统字体；等宽角色标签不一定真的等宽。

### 5.1 消息自动移除

实现：`src/windows/instance/expiry.rs` + `ui/instance/message-row.slint`。

- 开关：`[pet]` 的 `message_auto_remove`（默认 `60` 秒；`0` = 不移除），启动时读取一次。
- 每条消息 append 时写入 `deadline`；时钟是进程启动后的单调毫秒（`InstanceView::epoch`，i32，约 24.8 天环绕一次，比较用 wrapping 差值）。
- 33ms 的 `pump` 每帧调用 `expire_lines()`：
  1. 到期的行先置 `leaving = true`，并把 `deadline` 改成 `now + 240ms`；
  2. Slint 侧 `MessageRow` 播放 220ms 淡出：内容上移 6px、`opacity` 到 0；
  3. 240ms 后再 `remove` 该行，调用 `fix_show_role` 补齐角色标签，必要时安排贴底重试。
- 淡出期间行仍占位；真正删除后下方行才整体上移。
- `max_lines` 裁剪（`lines.remove(0)`）是立即删除，**不播淡出**；积压超过上限时最旧的行会直接消失。
- `deadline`/`leaving` 是 UI 内部字段，不在线上协议里；模型本来就是进程内的，重启/重连不会恢复旧消息计时。
- 改动画时长时要同步 `message-row.slint` 的 `220ms` 与 `expiry::FADE_OUT_MS`（240ms）。

## 6. 滚动与贴底

实现位置：`ui/instance/conversation.slint` + `InstanceView` 的 `stick_to_bottom/scroll_retries`。

结构：

```slint
Flickable {
    flicked => { root.activity(); root.scroll-position(root.at-bottom); }
    VerticalLayout {
        y: max(0px, parent.height - self.preferred-height); // 内容不足一屏时贴底
        padding: 8px;
        spacing: 6px;
        for item in root.lines : MessageRow { line: item; }
    }
}
```

- `at-bottom` 定义为 `content-height + content-y - flick.height < 50px`。
- 用户滚动触发 `flicked`：上报 at-bottom，Rust 更新 `stick_to_bottom`；同时上报 `activity`。
- 新消息到达时，只有 `stick_to_bottom == true` 才安排贴底；用户上滚超过阈值后不会被打扰。
- 贴底执行：Rust 在 pump 定时器中连续 3 个 tick（约 99ms）调用 `invoke_scroll_to_bottom()`，给布局留出更新时间；这是为了修复“最后一行已到达但布局还没算完”的尾巴。
- 发送消息时强制 `stick_to_bottom = true` 并安排 3 次贴底。
- 到期删行后（`expiry::expire_lines`）如果 `stick_to_bottom` 为 true，同样安排 3 次贴底重试，避免视图停在半空。
- 没有虚拟化：`Flickable` 会布局所有行；`max_lines` 限制总行数。设计稿里的 `ListView` 是后续优化方向。

## 7. 输入与发送

实现：`ui/instance/composer.slint` + `InstanceView::on_send`。

- 输入是自绘暗色 `TextInput`（不是 std `LineEdit`），32px 高，获得焦点时边框变主色。
- 占位符 `Type message here...` 由覆盖的 `Text` 绘制；输入为空时显示。
- 点击输入区留白会调用 `input.focus()`。
- `edited` 只上报 `activity`；文本通过 `text <=> root.draft` 双向绑定。
- `accepted`（Enter）触发 `send`。
- **发送按钮**：`composer.slint` 中的 `send-button` 代码块当前被注释（2026-12-12 工作树）。因此 UI 上没有“发送”按钮，**只能用 Enter 发送**。恢复方式见 [maintenance.md](maintenance.md) 的 2.5 节。
- 发送流程：
  1. 读取 `draft`（允许空字符串，和 frontend 一致）；
  2. 记录到 `last_sent`；
  3. `bus.invoke("message", [text])`，并在 tokio runtime 上 await `InvokeFuture`；
  4. 清空 draft、重新聚焦输入框、强制贴底、重置自动回被动；
  5. 失败（`InvokeFuture` 返回 `Err`，投递为 `InstanceEvent::SendError`）时：若 draft 仍为空，恢复 `last_sent`；显示 3 秒 `error-text`。
- 不做本地乐观消息：只有服务端回推 `message` 事件后才显示。
- IME/剪贴板/选区/撤销由 `TextInput` 负责；代码没有手动调用 winit 的 IME API。Enter 提交、中文组合输入需要在真实输入法下手工验证。
- Esc 由外层 `FocusScope.key-pressed` 处理（冒泡阶段，不是 capture）；如果输入法/输入框消费了 Esc，则不会回被动。

当前 `composer.slint` 中按钮被注释，是“输入框 + Enter”的实际行为；README 里“发送按钮”的描述已经落后于工作树，见 known-limitations。

## 8. 状态栏与 Detail

实现：`ui/instance/status-bar.slint` + `InstanceView::apply_data`。

- `running = data.state != "idle"`；`Idle` 用描边 tag，`Run` 用主色填充。
- `statusData` 为 null：`status-type/status-message` 置空，状态区隐藏；否则显示 `type · message`，单行 `elide`。
- `meta` 不参与渲染。
- `agent` 由 `InstanceData` 保存但当前没有使用（Detail 未实现）。
- Detail：调用 `show_error("Detail 窗口尚未实现")`，3 秒后消失；不会打开新窗口。
- 主窗口不渲染 modules；`modules` 字段只反序列化，未使用。

## 9. 被动 / 激活状态机

实现：`src/windows/instance/activation.rs`（`toggle/activate/passivate/note_activity/apply_hit_test`）、`hotkey.rs`（全局快捷键）、`callbacks.rs`（Slint 回调接线）。

```mermaid
stateDiagram-v2
    [*] --> Passive: pet 启动（hotkey 可用）
    [*] --> Active: pet 启动（hotkey 不可用或 YULUO_DEBUG_ACTIVE）
    Passive --> Active: Super+M
    Active --> Passive: Super+M / Esc / 15s 无操作
    Active --> Hidden: WM close request（active 保持 true）
    Passive --> Hidden: WM close request（active 保持 false）
    Hidden --> Active: 热键且 active == false（show + activate）
    Hidden --> Passive: 热键且 active == true（show + passivate）
```

**Hidden 不是独立状态**：`on_close_requested` 只调用 `hide()`，既不修改 `active`，也不停止 auto-passive Timer。之后热键走 `toggle()`：先 `show()`，再按当前 `active` 取反。因此从 active 隐藏后按热键会显示窗口但回到 passive；从 passive 隐藏后按热键会显示并激活。若希望“隐藏后总是恢复为 active”，需要同时改 `on_close_requested` 与 `toggle()`。

### 进入 active（`activate`）

1. 已 active 则只重新聚焦并重置计时（幂等）。
2. 若 X11 可用：读取当前输入焦点；不是自身窗口时记录到 `prev_focus`。
3. `active = true` → Slint chrome 出现。
4. `apply_hit_test()`：开启鼠标命中（`set_cursor_hittest(true)`）。
5. `pet::focus()`：winit `focus_window()`；失败则设置 30 次属性重试。
6. `invoke_focus_input()` 聚焦输入框。
7. `arm_auto_passive()`：仅当 pet_shell、`auto_passive_secs > 0`、hotkey 注册成功时启动单次 Timer。

### 进入 passive（`passivate`）

1. `invoke_clear_input_focus()`。
2. `active = false`，停止自动回被动计时。
3. `apply_hit_test()`：根据配置关闭鼠标命中。
4. 恢复 `prev_focus`：目标窗口仍存在则 `set_input_focus(Some)`，否则 `set_input_focus(None)`，避免桌宠吞键盘。
5. 清空 `prev_focus`。

### 触发条件

| 触发 | 行为 |
| --- | --- |
| `Super+M` pressed | `toggle()`；隐藏时先 `show()` |
| Esc | 仅 pet、active、hotkey 可用时 passivate |
| 15s 无活动 | 自动 passivate（条件同上） |
| 输入编辑 / 对话滚动 / 发送 | `activity` → 重置自动回被动计时 |
| header 拖拽 | 调 winit `drag_window()`；**不**重置自动回被动计时 |
| WM close | pet 隐藏，normal 退出事件循环 |

注意：`InstanceView.hotkey` 为 `None`（注册失败）时应用以 active 启动，并且 Esc/自动回被动都被禁用（`request_passive` 和 `arm_auto_passive` 都检查 `hotkey.borrow().is_some()`）。这是有意的兜底，避免没有恢复入口时把窗口锁在被动。

### 启动阶段

- pet：`show()` 后立即 `passivate()`（启动前记录的 `startup_focus` 会被恢复），尽量不让启动抢焦点。
- 如果 hotkey 注册失败，改为 `activate()` 并打印提示。
- debug 构建可用 `YULUO_DEBUG_ACTIVE=1` 强制 active（不影响 release）。
- normal：`active` 在 `new` 中就是 true，`start` 只 `apply_hit_test()`，没有 hotkey/被动逻辑。

## 10. 焦点交接

实现：`activation.rs`（`activate` 记录、`passivate` 恢复）+ `pet.rs::window_id` + `x11.rs`。完整平台细节见 [x11-and-placement.md](x11-and-placement.md#7-焦点交接)。这里只强调行为：

- 启动前记录一次当前输入焦点作为初始 `prev_focus`。
- 每次 activate 前记录当前焦点（排除自身），passivate 时恢复。
- 使用 x11rb 直接 `get_input_focus`/`set_input_focus`，没有走 `_NET_ACTIVE_WINDOW`；个别 WM 可能覆盖。
- X11 连接失败时只跳过焦点交接，不影响窗口显示。

## 11. 错误、空态与恢复

| 情况 | 当前行为 |
| --- | --- |
| 服务端未启动 / 连接失败 | 窗口照常显示；日志重复输出 `实例服务断开：...`；发送会失败并恢复草稿 |
| InstanceData 解析失败 | 保留上次有效状态；只打日志，不清空对话 |
| message 事件格式错误 | 跳过该条并打日志 |
| 发送失败 | 恢复 `last_sent`（仅当草稿为空）+ 3s 错误行 |
| Detail 点击 | 3s 错误行“Detail 窗口尚未实现” |
| X11 连接失败 | 贴角/焦点降级；窗口仍可显示 |
| 无合成器 | 卡片不透明、radius 0 |
| 热键注册失败 | 以 active 启动；Esc/自动回被动禁用 |
| 配置目录只读 | 保存状态失败并打日志，不影响运行 |
| 空对话 | 空白区域，无占位文案；窗口尺寸不收缩 |

## 12. 修改入口

| 想改什么 | 主要文件 |
| --- | --- |
| 颜色/字号/间距 | `ui/theme.slint`、`ui/instance/*.slint` |
| 消息布局/角色样式 | `ui/instance/message-row.slint`、`src/windows/instance/model.rs` |
| 消息到期/淡出 | `src/windows/instance/expiry.rs`、`ui/instance/message-row.slint`、`src/config.rs` |
| 滚动/贴底 | `ui/instance/conversation.slint`、`events.rs::append_message/on_send/pump`、`expiry.rs::expire_lines` |
| 输入/发送 | `ui/instance/composer.slint`、`events.rs::on_send` |
| 数据流/事件处理 | `src/windows/instance/events.rs`、`lifecycle.rs` |
| Slint 回调/错误提示 | `src/windows/instance/callbacks.rs` |
| 状态机/热键/焦点 | `activation.rs`、`hotkey.rs`、`pet.rs` |
| 窗口事件/贴角刷新 | `window.rs`、`placement.rs`、`x11.rs` |
| 构造/启动顺序 | `src/windows/instance/lifecycle.rs` |
| 数据字段/协议 | `src/client/protocol.rs`、`reference/instance-protocol.md` |

更多改动步骤见 [maintenance.md](maintenance.md)。
