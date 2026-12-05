# yuluo Rust + Slint 客户端方案（client/）

## 1. 已确认的选择

| 维度 | 选择 |
| --- | --- |
| 目标范围 | 完整对齐 frontend：Dashboard、Instance、AgentSession、Memory 浏览器、Module Detail、设置 |
| 窗口模型 | 每个视图一个原生窗口，不做应用内 MDI |
| Instance 窗口 | 常驻右下角、半透明、默认鼠标穿透；快捷键/托盘激活后才显示输入框并可交互（桌宠式，只显示对话） |
| 系统集成 | 托盘菜单、全局快捷键、单实例、桌面通知 |
| 平台 | 仅 Linux X11 |
| 扩展机制 | 编译期 trait + `inventory` 分布式注册；模块自带 Slint 组件 + 工厂 trait |
| 数据建模 | 已知结构用 serde 强类型，未知字段用 `serde_json::Value` 兜底 |
| 网络 | `tokio` + `tokio-tungstenite`，完整实现 attach/detach/invoke/event/data/call/ping |
| 窗口生命周期 | 可配置：默认同 path 单例，模块可声明允许多开 |
| 持久化 | 配置 + 窗口状态都持久化 |
| 视觉 | Slint 原生主题，布局沿用 frontend，文案中文 |
| 通知 | 仅 Instance 新消息 |
| 关闭主窗口 | 隐藏到托盘 |
| 测试要求 | 不写自动化测试，保证 `cargo check/build/run` 可用 |

## 2. 总体架构

```text
Slint UI 主线程
  ├─ WindowManager：ViewKey -> Box<dyn View>，单例/多开策略
  ├─ AppContext：配置、Client、模块注册表、命令通道
  └─ 各窗口 View：Dashboard / Instance / AgentSession / Memory / Detail / Settings

tokio 后台运行时
  ├─ Client：WebSocket 连接、重连、心跳、RPC、Bus 引用计数
  ├─ Bus：path -> data / event / handlers
  ├─ 系统集成：tray / hotkey / notification / single-instance
  └─ UI 事件桥：mpsc + slint::invoke_from_event_loop

持久化
  └─ XDG 配置目录：config.toml + window-state.toml
```

核心原则：

- Slint 组件只能在 UI 线程创建和使用，tokio 任务只处理数据和命令。
- 高频 token 流做 30–60fps 合并后再推给 UI，避免每 token 一次重绘。
- 每个窗口的异步回调只持有 `Weak<Component>`，窗口关闭后自动失效。

## 3. 目录结构

```text
client/
├── Cargo.toml
├── build.rs
├── ui/
│   ├── app.slint              # 汇总导出所有窗口
│   ├── theme.slint            # 颜色、字号、间距等设计令牌
│   ├── models.slint           # 跨窗口 Slint struct
│   ├── components/            # 消息气泡、标签、列表行等
│   ├── dashboard.slint
│   ├── instance.slint
│   ├── agent-session.slint
│   ├── memory-explorer.slint
│   ├── module-detail.slint
│   ├── settings.slint
│   └── modules/               # 模块自带 UI
│       ├── emotion.slint
│       └── memory.slint
├── assets/
│   └── icon.png
└── src/
    ├── main.rs
    ├── app.rs                 # AppContext / 启动 / 退出
    ├── config.rs
    ├── client/
    │   ├── mod.rs
    │   ├── protocol.rs        # 消息枚举与 serde
    │   ├── connection.rs      # WS、重连、心跳
    │   ├── bus.rs             # Bus、引用计数、订阅
    │   └── rpc.rs             # pending calls
    ├── model/                 # 强类型数据模型
    ├── state/                 # UI 模型与选择器
    ├── windows/
    │   ├── mod.rs             # WindowManager、View trait
    │   ├── dashboard.rs
    │   ├── instance.rs
    │   ├── agent_session.rs
    │   ├── memory_explorer.rs
    │   ├── module_detail.rs
    │   └── settings.rs
    ├── modules/
    │   ├── mod.rs             # InstanceModule trait + inventory 注册
    │   ├── emotion.rs
    │   ├── memory.rs
    │   └── unknown.rs
    └── integration/
        ├── tray.rs
        ├── hotkey.rs
        ├── notifications.rs
        ├── single_instance.rs
        └── x11.rs
```

## 4. 依赖方案

```toml
[dependencies]
slint = { version = "1.19", features = ["backend-winit", "renderer-femtovg", "compat-1-2"] }
tokio = { version = "1", features = ["rt-multi-thread", "macros", "time", "sync", "signal"] }
tokio-tungstenite = "0.28"
futures-util = "0.3"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
toml = "0.9"
thiserror = "2"
anyhow = "1"
tracing = "0.1"
tracing-subscriber = "0.3"
tracing-appender = "0.2"
directories = "6"
inventory = "0.3"
chrono = "0.4"
ksni = "0.2"
global-hotkey = "0.7"
notify-rust = "4"
single-instance = "0.3"
x11rb = "0.13"

[build-dependencies]
slint-build = "1.19"
```

`build.rs`：`slint_build::compile("ui/app.slint")`，`ui/app.slint` 统一 `export` 所有窗口组件。

## 5. 协议与数据层

### 5.1 消息类型

```rust
enum ClientMessage {
    Attach { path: Vec<String> },
    Detach { path: Vec<String> },
    Invoke { id: String, path: Vec<String>, name: String, args: Vec<Value> },
    Result { id: String, is_error: bool, data: Option<Value>, error: Option<Value> },
}

enum ServerMessage {
    Event { path: Vec<String>, event: String, args: Vec<Value> },
    Data { path: Vec<String>, data: Value },
    Result { id: String, is_error: bool, data: Option<Value>, error: Option<Value> },
    Call { id: String, path: Vec<String>, name: String, args: Vec<Value> },
    Ping,
}
```

- `path` 用 `Vec<String>`，以规范化字符串作为 `HashMap` key。
- `Result` 的 error 可能是任意 JSON，保留为 `Value`。
- 服务端每 5s 发 `ping`，客户端只更新 `last_seen`，不需要回 pong。
- 支持服务端 `call`，Bus 提供本地 handler 注册；没有 handler 时返回错误结果。

### 5.2 连接与重连

对齐 frontend 语义：

- 连接建立前，`invoke` 排队；`attach/detach` 不排队，由 onopen 按当前 Bus 状态重放。
- 断线时 reject 所有 pending calls，清空 invoke 队列。
- 指数退避：500ms × 2^n，上限 5s，连接成功后重置。
- 重连后重新 attach 所有 Bus，补发离线期间记录的 detach。
- 增加 15s 心跳超时：长时间没有 data/event/ping 视为连接失效。
- 后端只支持一个 WS 客户端；单实例机制避免自己和自己抢连接。若前端 dev server 同时连接，日志和 UI 给出“连接可能被其他客户端占用”的提示。

### 5.3 Bus

- `Bus { path, data: Arc<Value>, event_tx, handlers, ref_count }`。
- `attach(path)` 引用计数 +1；归零后延迟 250ms 再真正 detach，避免窗口快速关闭/重开导致重复拉数据。
- `subscribe()` 返回 `watch::Receiver<Arc<Value>>`；`on(event)` 返回取消句柄。
- 强类型适配：`Bus::typed::<T>()` 在 data 更新时 `serde_json::from_value`，解析失败保留上一次有效值并记录错误。

### 5.4 强类型模型

- `InstanceData`：`agent`、`state`、`modules`、`statusData`，`#[serde(flatten)] extra` 兜底。
- `AgentData`：`state`、`context`、`tokenCache`。
- `MemoryData`：`actives`、`checkpoint`。
- `Memory`、`StatusData`、`StreamToken`、`ProviderMessage` 等按后端字段定义。
- 未知模块类型走 `UnknownModule`，显示“未知模块 + id/path”。

## 6. 扩展机制

### 6.1 视图注册

```rust
pub trait ViewFactory {
    fn kind(&self) -> ViewKind;
    fn policy(&self) -> WindowPolicy;       // Singleton | Multi
    fn title(&self, key: &ViewKey) -> String;
    fn create(&self, ctx: AppContext, key: ViewKey) -> anyhow::Result<Box<dyn View>>;
}

pub trait View {
    fn window(&self) -> &slint::Window;
    fn show(&self);
    fn hide(&self);
    fn focus(&self);
    fn save_state(&self) -> WindowState;
    fn restore_state(&self, state: &WindowState);
}
```

- `inventory::collect!(ViewRegistration)`，各视图通过 `inventory::submit!` 注册。
- `WindowManager` 按 `ViewKey` 查找：单例则聚焦已有窗口，多开则新建并加序号。
- 新增视图不需要修改中心注册表。

### 6.2 Instance 模块

```rust
pub trait InstanceModule {
    fn type_id(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    fn summary(&self, bus: &Bus) -> ModuleSummary;
    fn open_view(&self, ctx: AppContext, path: Vec<String>) -> Option<ViewRequest>;
    fn register_handlers(&self, bus: &Bus) {}
}

pub struct ModuleRegistration {
    pub type_id: &'static str,
    pub create: fn() -> Box<dyn InstanceModule>,
}
```

- 模块工厂在 UI 线程创建，因此 trait 不要求 `Send + Sync`；`inventory` 只存函数指针。
- 模块自带 `.slint` 组件，通过 `open_view` 返回自己的原生窗口工厂。
- Detail 窗口用通用 `ModuleSummary` 列表展示模块；点击“打开”进入模块自己的窗口。
- emotion/memory 先实现；memory 的浏览器窗口是模块视图，同时也可从 Detail 打开。
- 未来若要动态插件，可把 `ModuleRegistration::create` 换成动态库加载，不影响上层。

## 7. 原生窗口与 Instance 桌宠模式

### 7.1 普通窗口

- 每个视图对应一个 Slint `Window` 组件实例。
- `WindowManager` 保存组件 handle，负责显示/隐藏/聚焦/关闭/状态恢复。
- 窗口标题：`inst@linghe`、`agent@...`、`memory@...` 等，与 frontend 一致。
- 关闭窗口时保存位置、尺寸、最大化状态；再次打开时恢复并 clamp 到工作区。

### 7.2 Instance 桌宠窗口

**窗口属性**

- `no-frame: true`
- `always-on-top: true`
- `Window.background: transparent`，根 `Rectangle` 使用半透明背景
- 尺寸默认 380×560，距主屏工作区右下角 16px
- 被动模式：不渲染输入框/状态栏，只显示对话；根面板 alpha 约 0.55
- 激活模式：alpha 1.0，显示输入框、状态、Detail 入口，可点击、可拖动、可聚焦

**鼠标穿透**

- 通过 `slint::winit_030::WinitWindowAccessor::with_winit_window` 拿到 winit 窗口。
- 被动模式调用 `set_cursor_hittest(false)`；激活模式调用 `set_cursor_hittest(true)`。
- X11 下 winit 用 XShape 设置输入区域，已确认可用。

**位置**

- 用 `x11rb` 读取 `_NET_WORKAREA` 得到主屏可用区域；失败则退回 winit monitor size。
- 用 Slint `Window::set_position/set_size` 放置，注意 logical/physical 与缩放因子换算。
- 激活模式允许拖动（winit `drag_window()`），位置持久化；被动模式锁定位置。

**激活/退出**

- 全局快捷键（默认 `Super+Shift+Y`）切换被动/激活。
- 托盘菜单“激活对话”同样切换。
- 点击桌面通知可激活（v1 至少做到通知出现；动作回调可后续补）。
- 激活后 15s 无操作自动回到被动模式；Esc 立即回到被动。
- 被动模式保留窗口显示，但隐藏输入并关闭鼠标命中；键盘焦点不保证释放，输入框不渲染即可。

**多实例策略**

- 默认只把一个实例（配置项 `pet.pinned_instance`，默认 `linghe`）作为桌宠常驻。
- 其他实例从 Dashboard 打开为普通原生窗口，避免多个半透明窗口堆叠。
- 该策略可在设置中修改。

### 7.3 透明与合成器

- Slint 在 `Window.background` 非不透明或 `no-frame` 时会请求 winit 透明窗口。
- X11 需要桌面合成器（compositor）才能正确显示透明；无合成器时自动降级为不透明背景，并在设置/日志中提示。

## 8. 视图实现要点

### Dashboard

- 订阅 `["agent"]` 与 `["inst"]`。
- 显示 Agents actives、Instances 列表、连接状态、设置入口。
- 点击列表项调用 `WindowManager::open`。
- 主窗口关闭时隐藏到托盘；提供“退出”按钮。

### Instance

- 订阅实例 path，解析 `InstanceData`。
- 事件 `message` 追加对话；支持 user/instance/info 三种角色。
- 输入框调用 `bus.invoke("message", text)`。
- 状态栏显示 idle/run 与 `statusData`。
- Detail 按钮打开 Module Detail 窗口。
- 桌宠模式只显示对话，激活后显示输入区。

### AgentSession

- 订阅 agent path，解析 `AgentData`。
- context 列表渲染 role/content/reasoning/tool_calls；token 流按 type 着色。
- debug 按钮：`debug.appendMessage`、`debug.next`、`debug.resume`、`debug.reset`。
- token 更新合并刷新，自动滚到底部。

### Memory Explorer

- 订阅 memory path，解析 `MemoryData`。
- 文件树：`list("")` 取日期目录，展开时 `list(dir)`；过滤 `.bak`，文件夹在前、日期倒序。
- 点击 `.md` 调 `get(cp)` 展示详情。
- `debug.memorize`、`debug.compact` 异步执行，完成后刷新树和当前详情。
- 树在 Rust 侧扁平化为 `MemoryRow` 模型，交给 Slint `ListView`。

### Module Detail

- 订阅实例 path，读取 `modules`。
- 通过 `ModuleRegistry` 找模块；未知类型显示 UnknownModule。
- 每个模块一行 summary + “打开”按钮，调用模块自己的窗口工厂。

### Settings

- WebSocket URL、自动重连、通知开关、快捷键、关闭到托盘、pinned instance、桌宠透明度/自动隐藏时间。
- 修改 URL 后重连；修改快捷键后重新注册；保存到 config.toml。
- 显示当前连接状态、X11 检测结果、快捷键注册错误。

## 9. Linux 系统集成

| 能力 | 方案 |
| --- | --- |
| 托盘 | `ksni`（StatusNotifierItem / DBus），菜单：显示 Dashboard、激活对话、连接状态、设置、退出 |
| 全局快捷键 | `global-hotkey`，X11 注册；冲突时设置页提示并允许修改 |
| 单实例 | `single-instance`，第二次启动发送 activate，首个实例显示 Dashboard |
| 桌面通知 | `notify-rust`，仅 Instance `role == "instance"` 新消息且窗口未激活时发送 |
| 工作区 | `x11rb` 读取 `_NET_WORKAREA` |
| 窗口控制 | `slint::winit_030::WinitWindowAccessor` + winit 0.30 |

托盘不可用时：关闭主窗口直接退出，避免进程无法找回；设置页和日志给出提示。

## 10. 配置与持久化

位置：`dirs::config_dir()/yuluo-client/`

```toml
[connection]
url = "ws://127.0.0.1:5172/api/ws"
auto_reconnect = true

[ui]
close_to_tray = true

[notifications]
enabled = true

[hotkeys]
toggle_pet = "Super+Shift+Y"
show_dashboard = "Super+Shift+D"

[pet]
pinned_instance = "linghe"
passive_opacity = 0.55
auto_passive_secs = 15
width = 380
height = 560
margin = 16

[windows.instance]
x = 0
y = 0
width = 420
height = 640
maximized = false
```

- 配置用 `toml`；窗口状态可同文件分表或单独 `window-state.toml`。
- 窗口移动/缩放用 winit 事件过滤监听，500ms 防抖后保存。
- 启动时加载配置，clamp 窗口到当前工作区；退出时保存。

## 11. 线程与 UI 桥接

- `main` 创建 tokio runtime（multi-thread），Slint 事件循环留在主线程。
- 网络/集成任务通过 `mpsc` 发送 `UiEvent`；UI 桥用 `slint::invoke_from_event_loop` 投递。
- UI 回调通过 `AppContext` 发送 `AppCommand` 或 `runtime.spawn`，不阻塞 UI。
- token/消息更新使用 `Arc<Mutex<...>>` 或每窗口独立合并器，按时间片刷新。
- 所有窗口组件用 `Weak` 捕获，避免 tokio 任务延长窗口生命周期。

## 12. 实施阶段

1. **骨架**：重命名 crate、build.rs、`ui/app.slint`、theme、日志、配置、WindowManager。
2. **协议层**：消息枚举、WS 连接、重连、心跳、Bus、RPC、强类型模型。
3. **基础视图**：Dashboard、Instance、Settings。
4. **功能视图**：AgentSession、Memory Explorer、Module Detail。
5. **扩展机制**：InstanceModule trait、inventory 注册、emotion/memory 模块、UnknownModule。
6. **桌宠窗口**：透明/无边框/置顶/右下角、鼠标穿透、激活/自动回被动、位置持久化。
7. **系统集成**：托盘、全局快捷键、单实例、通知。
8. **收尾**：窗口状态持久化、错误提示、README/AGENTS 更新、手工验收。

## 13. 验收标准

- `cargo check`、`cargo build`、`cargo run` 通过。
- 启动后能连接 `ws://127.0.0.1:5172/api/ws`，Dashboard 显示 agents/instances。
- 打开 Instance 窗口可收发消息；AgentSession 的 context/token/debug 操作正常。
- Memory Explorer 能列目录、读记忆、执行 memorize/compact。
- Module Detail 能列出模块并打开模块窗口；未知模块有兜底显示。
- 设置修改后能保存并生效（URL 重连、快捷键重注册）。
- 托盘菜单、全局快捷键、单实例、Instance 新消息通知可用。
- 桌宠窗口默认鼠标穿透、半透明；快捷键/托盘激活后显示输入并可交互；失活后恢复。
- 退出重开能恢复窗口位置/尺寸与配置。
- 无自动化测试要求，但关键路径需手工验证。

## 14. 风险与备选

| 风险 | 应对 |
| --- | --- |
| X11 无合成器导致透明失效 | 检测并降级为不透明；设置页提示 |
| 全局快捷键被占用 | 注册失败时提示，保留托盘入口，允许修改 |
| 托盘宿主缺失 | 关闭主窗口改为退出，避免进程失联 |
| 后端只允许一个 WS 客户端 | 单实例；检测频繁断线并提示可能被其他客户端占用 |
| Slint 组件非 Send/Sync | 所有 Slint 组件只在 UI 线程创建/使用，tokio 只传数据 |
| inventory 仅编译期 | 满足当前高扩展性；未来动态插件再替换工厂加载方式 |
| 多实例桌宠堆叠 | 默认只 pinned instance 做桌宠，其余普通窗口 |
| Wayland | 明确 v1 仅支持 X11；Wayland 下禁用穿透/全局快捷键并提示 |
