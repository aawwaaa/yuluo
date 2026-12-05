# yuluo Rust + Slint 客户端方案（client/）

> **修订范围**：本次只细化 **Instance 窗口**（§7），其余视图保留原草案、不在本次设计内；参考 `frontend/` 与 `protocol/`，不参考 `backend/`。

主要参考：

- `frontend/src/comps/Instance.tsx`、`Instance.css`：组件结构、角色分组、气泡样式、输入/状态栏、自动滚动阈值。
- `frontend/src/client.ts`：Bus 引用计数、attach/detach、事件与数据语义。
- `protocol/base.ts`、`protocol/modules/*`：`ClientBusIInstance` 的 data/event/method 形状。
- `client/ui/instance/`、`client/src/main.rs`：现有 Slint 骨架。
- Slint 1.19.1 源码：winit 后端的透明窗口、`set_cursor_hittest`、`drag_window`、`ListView`、`focus()`、`Timer`。

> **实现状态（v1，2026-12-05）**：§7 的桌宠/普通窗、WS/Bus、消息渲染、热键/穿透/自动回被动/焦点恢复、位置持久化已落地（`client/src/windows/instance/`、`client/ui/instance/`）。与设计稿的差异：
> - 会话列表用 `Flickable + VerticalLayout` 贴底（§7.6 的 `ListView` 方案留作后续虚拟化）；
> - 输入用自绘暗色 `TextInput`（§7.7 的 `LineEdit` 因浅色原生外观替换）；
> - 强制 winit X11（`with_x11()`），v1 不处理 Wayland 降级；
> - Detail 窗口、通知投递、托盘、多视图 `WindowManager`/inventory 尚未实现（Instance 侧保留入口/降级提示）。

## 1. 已确认的选择

| 维度 | 选择 |
| --- | --- |
| 目标范围 | 完整对齐 frontend；**本次修订只细化 Instance 窗口**，其余视图沿用原草案（§8），范围边界见 §15 |
| 窗口模型 | 每个视图一个原生窗口，不做应用内 MDI |
| Instance 窗口 | 同一组件两种壳：pinned 实例为桌宠（右下角、无边框、置顶、半透明、默认穿透，只显示对话）；其余实例为普通原生窗 |
| Instance 交互 | 被动/激活两态；热键/托盘激活后才显示输入框并可交互；Esc 或 15s 无操作回被动；失活恢复原焦点 |
| 系统集成 | 托盘菜单、全局快捷键、单实例、桌面通知 |
| 平台 | 仅 Linux X11（Wayland 降级为普通窗，见 §7.11） |
| 扩展机制 | 编译期 trait + `inventory` 分布式注册；模块自带 Slint 组件 + 工厂 trait |
| 数据建模 | 已知结构用 serde 强类型，未知字段用 `serde_json::Value` 兜底 |
| 网络 | `tokio` + `tokio-tungstenite`，完整实现 attach/detach/invoke/event/data/call/ping |
| 窗口生命周期 | 默认同 path 单例；pet 窗口与应用同生命周期（只 hide/show），普通窗关闭即销毁 |
| 持久化 | 配置 + 窗口状态；pet 存距右下角的相对偏移，普通窗存绝对 rect |
| 视觉 | Slint 原生主题 + frontend 令牌；布局/文案沿用 frontend（气泡、标签、发送按钮） |
| 通知 | 仅 pet 实例、角色为 `instance` 的新消息（被动/隐藏时） |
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
│   ├── models.slint           # 跨窗口 Slint struct（含 InstanceRole / ConversationLine）
│   ├── components/            # 通用消息气泡、标签、列表行等
│   ├── instance/              # Instance 窗口（本次重点）
│   │   ├── instance-window.slint
│   │   ├── conversation.slint
│   │   ├── message-row.slint
│   │   ├── status-bar.slint
│   │   └── composer.slint
│   ├── dashboard.slint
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
    │   ├── instance/          # Instance 窗口（本次重点）
    │   │   ├── mod.rs         # InstanceWindowView、View 实现、创建顺序
    │   │   ├── controller.rs  # Bus 绑定、data/event -> UI、模式状态机
    │   │   ├── model.rs       # 角色归一化、分组、裁剪
    │   │   ├── pet.rs         # winit：hittest/focus/drag（仅此处调用 winit 扩展）
    │   │   ├── placement.rs   # 工作区、offset、clamp、DPI
    │   │   └── x11.rs         # x11rb：workarea/monitors/compositor/focus hints
    │   ├── dashboard.rs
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
# 1.19 通过 unstable-winit-030 暴露 winit 0.30 接入；该特性同时启用 backend-winit
slint = { version = "~1.19", default-features = false, features = [
    "std",
    "backend-winit",
    "unstable-winit-030",
    "renderer-femtovg",
    "compat-1-2",
] }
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
# 默认不启用扩展；randr 用于枚举显示器，_NET_WORKAREA 用 xproto 即可
x11rb = { version = "0.13", features = ["randr"] }
# 仅用于从 winit window 取 X11 window id（跳过任务栏/粘性 hints）
raw-window-handle = "0.6"

[build-dependencies]
slint-build = "1.19"
```

要点：

- `slint::winit_030::{WinitWindowAccessor, winit}` 在 1.19 里位于 `unstable-winit-030` 特性之后；不加这个特性，§7 的穿透/拖动/焦点代码无法编译。该特性是 unstable，升级前先跑 §7.18。
- 启动时必须显式选 winit 后端，否则 `with_winit_window()` 永远返回 `None`：

  ```rust
  slint::BackendSelector::new()
      .backend_name("winit".into())
      .select()?;
  ```

  也可在启动脚本里设 `WINIT_UNIX_BACKEND=x11`。
- `raw-window-handle` 版本必须与 winit 的 `rwh_06` 对齐（0.6）；不实现任务栏 hint 时可以删掉。
- `x11rb` 默认不带扩展特性，用 RandR 必须显式 `features = ["randr"]`。

`build.rs`：`slint_build::compile("ui/app.slint")`，`ui/app.slint` 统一 `export` 所有窗口组件。

## 5. 协议与数据层

### 5.1 消息类型

```rust
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum ClientMessage {
    Attach { path: Vec<String> },
    Detach { path: Vec<String> },
    Invoke { id: String, path: Vec<String>, name: String, args: Vec<Value> },
    Result { id: String, is_error: bool, data: Option<Value>, error: Option<Value> },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum ServerMessage {
    Event { path: Vec<String>, event: String, args: Vec<Value> },
    Data { path: Vec<String>, data: Value },
    Result { id: String, is_error: bool, data: Option<Value>, error: Option<Value> },
    Call { id: String, path: Vec<String>, name: String, args: Vec<Value> },
    Ping,
}
```

- 线上字段是 camelCase（`isError`、`statusData`），结构体必须用 `rename_all_fields = "camelCase"`；手写 `is_error` 会解析不到。
- `Result` 的 `data` / `error` 互斥：成功只有 `data`，失败只有 `error`，所以两个都是 `Option`；error 可能是任意 JSON，保留为 `Value`。
- `path` 用 `Vec<String>`，以规范化字符串作为 `HashMap` key。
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

Instance 只依赖 `protocol/base.ts` 里的 `ClientBusIInstance` 形状：

```rust
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstanceData {
    pub agent: Vec<String>,
    pub state: String,                                 // "idle" / "run"；未知值按 run 处理
    pub modules: BTreeMap<String, InstanceModuleRef>,  // 主窗口不用，只有 Detail 需要
    pub status_data: Option<StatusData>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// 线上形态：{"emotion": ["emotion", ["inst","linghe","modules","emotion"]]}
#[derive(Debug, Clone, Deserialize)]
pub struct InstanceModuleRef(pub String, pub Vec<String>);

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StatusData {
    #[serde(rename = "type")]
    pub kind: String,
    pub message: String,
    pub meta: Value,          // 不参与渲染
}

#[derive(Debug, Clone, Deserialize)]
pub struct InstanceMessage {
    pub role: String,         // user / instance / info / 其他
    pub content: String,
}
```

- `state` 故意保留为 `String`：用 enum 时未知状态会让整条 data 解析失败；渲染只关心 `state != "idle"`。
- `statusData` 允许为 null → `None`；主窗口只显示 `type` 与 `message`。
- `modules` 的值是二元组；主窗口不解析模块内容（§7.7），Detail 再按 type 找模块。
- 事件：`ServerMessage::Event { event: "message", args }`，`args[0]` 反序列化为 `InstanceMessage`；格式错误跳过并记录日志。
- 方法：`invoke("message", [text])`；frontend 是 fire-and-forget，Rust 需要处理返回/失败以给 UI 反馈。
- data 每次整体替换，不做字段合并；解析失败保留上一次有效值并记录错误（同 `Bus::typed` 策略）。
- 其他模型沿用原草案：`AgentData`（`state`/`context`/`tokenCache`）、`MemoryData`（`actives`/`checkpoint`）、`Memory`、`StreamToken`、`ProviderMessage`。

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
    /// 关闭请求时只隐藏、不销毁（桌宠窗口用）
    fn is_persistent(&self) -> bool { false }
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
- **Instance 主窗口不内嵌模块组件**：与 frontend 当前行为一致（emotion/memory 组件返回空 div）；模块只出现在 Detail 与模块自己的窗口。若未来需要内联，可在 `InstanceModule` 增加 `inline_view()` 并给主窗口预留插槽，v1 不实现。
- Detail 窗口用通用 `ModuleSummary` 列表展示模块；点击“打开”进入模块自己的窗口。
- emotion/memory 先实现；memory 的浏览器窗口是模块视图，同时也可从 Detail 打开。
- 未来若要动态插件，可把 `ModuleRegistration::create` 换成动态库加载，不影响上层。

## 7. 原生窗口与 Instance 窗口设计（重点）

> 本节是本次修订的核心，只覆盖 Instance 窗口。Dashboard、AgentSession、Memory、Module Detail、Settings 仍按第 8 节的原草案，不在本节细化。代码片段是结构示意，最终以能通过 `slint-build` 的写法为准。

### 7.1 通用窗口约定与命名

- 每个视图对应一个 Slint `Window` 组件实例；`WindowManager` 保存组件 handle，负责 show/hide/focus/close/状态恢复。
- 关闭窗口时保存位置、尺寸、最大化状态；再次打开时恢复并 clamp 到工作区。
- 视图可声明 `is_persistent()`（§6.1）：persistent 视图（pet）的 close 请求只隐藏，不销毁。
- 标题沿用 frontend 的拼接方式：`format!("{}@{}", kind, path.join(","))`。
  - Instance：`inst@inst,linghe`（frontend 的 `` `inst@${path}` `` 会把数组字符串化成逗号连接）；
  - Detail：`inst@inst,linghe@detail`；
  - 其他视图同理。
- 标题里含逗号看起来略怪，但为了和 frontend 完全一致，v1 保留；若产品上更希望 `inst@linghe`，只在 `title()` 一处修改即可。

### 7.2 Instance 范围、入口与生命周期

- **一个 path 一个窗口**：`ViewKey::Instance(path_key)`（`path_key = path.join(",")`）使用 `WindowPolicy::Singleton`；重复打开只 `focus()`。
- **全应用最多一个桌宠**：由 `pet.enabled` 与 `pet.pinned_instance` 决定，默认 `linghe`（path `["inst", "linghe"]`）；其余 Instance 打开为普通窗口（v1）。
- **唯一入口**：`WindowManager::open(Instance(path))`：
  - path 命中 pinned 且 `pet.enabled` → 已有 pet 则激活，否则创建 pet；
  - 否则创建/聚焦普通窗口。
- **生命周期**：pet 与应用同生命周期，只 hide/show、不销毁；普通窗口关闭即销毁并 detach Bus。
- **壳固定**：窗口创建时确定 `Shape::Pet` 或 `Shape::Normal`，运行期不切换；修改 `pet.enabled` / `pinned_instance` 需重启（v1）。
- **线程**：Slint 组件只在 UI 线程创建/读写；网络与集成事件经 §11 的桥接进入 UI 线程；窗口回调用 `Weak` 捕获。
- **pinned 实例不存在时**：窗口照常显示空对话并 attach；收到 data 后自然出现。不要因为 `["inst"]` 列表暂时没有它而隐藏窗口。

### 7.3 与 frontend 的对应关系

| 行为 | frontend 实现（参考） | Rust/Slint 实现 | 备注 |
| --- | --- | --- | --- |
| 订阅 | `useClientBus(path)`，挂载 attach，卸载 detach | `Bus::attach(path)` + 引用计数 | Detail 与主窗共享同一 path |
| 数据 | `{agent, state, modules, statusData}` | `InstanceData`（§5.4） | 解析失败保留上次值 |
| 消息事件 | `bus.on("message", ({role, content}))` | `ServerMessage::Event { event: "message" }` | 只追加，不改写历史 |
| 发送 | `bus.invoke("message", value)` | `Bus::invoke("message", [text])` | 前端不处理失败；Rust 显示 inline 错误 |
| 角色 | user / instance / info，其余沿用原 role 的默认样式 | `InstanceRole` + `label` | 未知角色按 other 渲染 |
| 自动滚动 | `scrollHeight - scrollTop - clientHeight < 50` 时贴底 | 同一阈值，见 §7.6 | 用户主动上滚时不打扰 |
| 窗口 | 应用内 `WindowFrame` | 原生 Window（pet/normal） | 见 §7.4 |
| 标题 | `inst@${path}` → `inst@inst,linghe` | 同左 | 见 §7.1 |
| 模块 | 主窗口渲染模块组件（emotion/memory 当前返回空 div） | 主窗口不渲染模块；摘要只在 Detail | 见 §6.2 |
| 消息上限 | 无 | 默认 1000 行，超出从头删除 | 防无限增长 |
| Detail | 应用内窗口，标题 `inst@<path>@detail` | `AppCommand::OpenDetail`，交给 WindowManager | 内容不在本节 |

补充：

- frontend 的 `Detail` 组件打开后会再次 `useClientBus(path)`，依赖 client 的引用计数共享同一个 Bus；Rust 必须保留同样的语义。
- frontend 主窗口的 modules 容器实际渲染不出内容（模块组件返回空 div），Rust 不需要为了“像 frontend”而硬塞模块 UI。

### 7.4 两种窗口壳

| 维度 | Pet（桌宠） | Normal（普通窗） |
| --- | --- | --- |
| Slint 根 | `InstanceWindow`，`pet: true` | 同一组件，`pet: false` |
| 边框 | `no-frame: true`，自绘 3px 圆角卡片 | 原生标题栏与边框 |
| 置顶 | `always-on-top: true` | 否 |
| 背景 | `Window.background: transparent` + 卡片 alpha | 透明窗口背景 + 不透明卡片（radius 0） |
| 尺寸 | 380×560 逻辑像素（配置）；创建时固定，运行期不可缩放（改配置需重启） | 480×640 默认，可缩放，min 320×360 |
| 位置 | 右下角锚定，存 `offset_x/offset_y`（距右/下边缘） | 绝对 `x/y`，clamp 到工作区 |
| 鼠标命中 | 被动时 `set_cursor_hittest(false)` | 始终可交互 |
| chrome | 被动只有对话；激活显示 header/status/composer | 始终显示 status/composer |
| 自动回被动 | 15s 无操作 / Esc | 不启用 |
| 关闭 | 只隐藏（`CloseRequestResponse::HideWindow`） | 销毁窗口并 detach |
| 通知 | 被动/隐藏时可发 | 不发 |
| 任务栏 | 隐藏（X11 hint，可选） | 正常显示 |

规则：

- **选择**：`path == ["inst", pinned_instance] && pet.enabled` → Pet；否则 Normal（`pet.enabled = false` 时 pinned 也按 Normal 打开）。
- **创建顺序**（两种壳一致）：
  1. 读配置，计算位置/尺寸；
  2. `InstanceWindow::new()` → 设置 `pet`/`active`（normal 直接为 true）/`compositing`/`title-text`/model → `set_size(LogicalSize)` → `set_position(LogicalPosition)`。这些都在 `show()` 之前，Slint 会写进窗口属性，避免可见跳动；
  3. `show()`；
  4. 窗口真正创建后（`Mapped` 或首次 `with_winit_window` 成功）再应用 winit/X11 属性（hittest、焦点、hints）；拿不到窗口用 0ms 定时器重试；
  5. attach Bus，开始接收 data/event。
- **启动焦点**：`show()` 可能短暂获得焦点；第 4 步立即执行一次被动化（清输入焦点、`set_cursor_hittest(false)`、恢复先前焦点），把影响压到一帧。
- **窗口标志**：`no-frame` / `always-on-top` / `background` 必须在 `show()` 前确定；运行期改 `no-frame` 会触发 `set_decorations`，与 X11 WM 的组合行为不稳定，v1 不依赖。

### 7.5 Slint 组件结构

| 文件 | 职责 |
| --- | --- |
| `ui/theme.slint` | 颜色、字号、间距、圆角令牌（实例子集见下） |
| `ui/models.slint` | `InstanceRole`、`ConversationLine` |
| `ui/instance/instance-window.slint` | `Window` 根：两种壳、按键、焦点、整体布局 |
| `ui/instance/conversation.slint` | `ListView`、贴底、自动滚动 |
| `ui/instance/message-row.slint` | 角色标签、气泡、info 行 |
| `ui/instance/status-bar.slint` | Idle/Run 标签、statusData、Detail 入口 |
| `ui/instance/composer.slint` | 输入框、发送按钮 |
| `ui/app.slint` | 统一 export 所有窗口（含 `InstanceWindow`） |

组件树：

```text
InstanceWindow (Window)
├─ FocusScope                         // Esc / 键盘事件冒泡出口
│  └─ card (Rectangle 3px 圆角, 1px 边框, alpha 0.55/1.0)
│     └─ VerticalLayout
│        ├─ header         (仅 pet && active: 24px, 标题 + 拖拽热区)
│        ├─ conversation   (vertical-stretch; ListView, 贴底)
│        ├─ status-bar     (active 或 normal: 标签 + statusData + Detail)
│        ├─ composer       (active 或 normal: LineEdit + 发送)
│        └─ error-row      (error-text 非空时显示，3s 后清除)
```

- pet 激活态的 24px header 是唯一新增的 chrome，承担“拖动 + 显示标题”两件事；frontend 里这两个职责由 `WindowFrame` 标题栏承担，内容区没有 header。normal 壳用原生标题栏，不再画 header。

结构示意：

```slint
// ui/instance/instance-window.slint（结构示意，非最终代码）
// FocusScope / VerticalLayout / Rectangle / Text 是内建元素，无需 import
import { Theme } from "../theme.slint";
import { ConversationLine } from "../models.slint";
import { Conversation } from "conversation.slint";
import { StatusBar } from "status-bar.slint";
import { Composer } from "composer.slint";

export component InstanceWindow inherits Window {
    in property <bool> pet: true;
    in property <bool> active: false;
    in property <bool> compositing: true;
    in property <[ConversationLine]> lines;
    in property <bool> running: false;
    in property <string> status-type: "";
    in property <string> status-message: "";
    in-out property <string> draft: "";
    in property <string> error-text: "";
    in property <string> title-text: "inst@";

    callback send();
    callback drag-window();
    callback open-detail();
    callback activity();
    callback request-passive();

    title: title-text;
    no-frame: pet;              // 必须在 show() 前确定
    always-on-top: pet;
    background: transparent;

    FocusScope {
        width: 100%;
        height: 100%;

        // 冒泡阶段处理 Esc：输入法/输入框先有机会消费
        key-pressed(event) => {
            if (event.text == Key.Escape) { root.request-passive(); accept }
            else { reject }
        }

        card := Rectangle {
            width: 100%;
            height: 100%;
            background: root.compositing
                ? Theme.bg.with-alpha(root.pet && !root.active ? 0.55 : 1.0)
                : Theme.bg;
            border-width: root.pet ? 1px : 0px;
            border-color: Theme.border;
            border-radius: root.pet ? Theme.radius-lg : 0px;
            clip: true;

            VerticalLayout {
                if root.pet && root.active : Rectangle {
                    height: 24px;
                    Text {
                        text: root.title-text;
                        color: Theme.text-muted;
                        font-size: Theme.text-xs;
                        vertical-alignment: center;
                        x: Theme.space-4;
                    }
                    TouchArea {
                        pointer-event(ev) => {
                            if (ev.kind == PointerEventKind.down) { root.drag-window(); accept }
                            else { reject }
                        }
                    }
                }

                conversation := Conversation {
                    lines: root.lines;
                    activity => { root.activity(); }
                }

                StatusBar {
                    visible: root.active || !root.pet;
                    running: root.running;
                    status-type: root.status-type;
                    status-message: root.status-message;
                    open-detail => { root.open-detail(); }
                }

                composer := Composer {
                    visible: root.active || !root.pet;
                    draft <=> root.draft;
                    activity => { root.activity(); }
                    send => { root.send(); }
                }

                if root.error-text != "" : Rectangle {
                    height: 24px;
                    Text {
                        x: Theme.space-4;
                        width: parent.width - 2 * Theme.space-4;
                        text: root.error-text;
                        color: Theme.accent-red;
                        font-size: Theme.text-xs;
                        vertical-alignment: center;
                        overflow: elide;
                    }
                }
            }
        }
    }

    public function focus-input() { composer.focus-input(); }
    public function clear-input-focus() { composer.clear-input-focus(); }
    public function scroll-to-bottom-if-near() { conversation.scroll-to-bottom-if-near(); }
}
```

成员约定：

| 成员 | 方向 | 类型 | 说明 |
| --- | --- | --- | --- |
| `pet` | in | bool | 壳类型；创建前设置 |
| `active` | in | bool | 激活态；normal 恒 true |
| `compositing` | in | bool | 无合成器时 false，卡片改不透明 |
| `lines` | in | [ConversationLine] | Rust 侧 `VecModel`，只 push/裁剪 |
| `running` | in | bool | `state != "idle"` |
| `status-type` / `status-message` | in | string | statusData |
| `draft` | in-out | string | 输入草稿 |
| `error-text` | in | string | 发送失败提示（空则不显示） |
| `title-text` | in | string | `inst@...` |
| `send` / `drag-window` / `open-detail` / `activity` / `request-passive` | callback | — | 交给控制器 |

主题令牌（与 `frontend/src/index.css` 对齐的 Instance 子集）：

```slint
// ui/theme.slint（结构示意）
export global Theme {
    property <color> bg: #0f172a;
    property <color> bg-elevated: #1e293b;
    property <color> surface: #334155;
    property <color> text: #f1f5f9;
    property <color> text-secondary: #94a3b8;
    property <color> text-muted: #64748b;
    property <color> text-inverse: #0f172a;
    property <color> primary: #6366f1;
    property <color> primary-dark: #4f46e5;
    property <color> primary-light: #818cf8;
    property <color> accent-red: #ef4444;
    property <color> border: #334155;

    property <length> text-xs: 12px;
    property <length> text-sm: 14px;
    property <length> space-1: 2px;
    property <length> space-2: 4px;
    property <length> space-3: 6px;
    property <length> space-4: 8px;
    property <length> radius-sm: 1px;
    property <length> radius-md: 2px;
    property <length> radius-lg: 3px;
}
```

- 字号/间距直接换算 frontend：`--text-sm`=14px、`--text-xs`=12px、`--space-3`=6px、`--space-4`=8px、`--radius-lg`=3px。
- 字体沿用系统默认；角色标签用等宽字体（`"JetBrains Mono"` 等）时若系统缺失，Slint 会退化到默认字体，不阻塞功能。v1 不打包字体。
- frontend 风格是“紧凑工业风、避免圆角/阴影”，所以卡片/气泡最大 3px 圆角、无阴影。

### 7.6 会话列表

数据模型：

```slint
// ui/models.slint
export enum InstanceRole { user, instance, info, other }

export struct ConversationLine {
    role: InstanceRole,
    label: string,        // user / instance / 原始 role
    content: string,
    show-role: bool,      // 是否显示角色标签
}
```

Rust 侧构建规则：

1. `"user"` → `User`，`"instance"` → `Instance`，`"info"` → `Info`，其余 → `Other`，`label` 保留原始 role 字符串。
2. `show-role = role != Info && (index == 0 || 前一行的 role != 当前 role)`。
3. `content` 只做 `\r\n` / `\r` → `\n`；不解析 Markdown、不渲染图片（Instance `message` 事件没有附件字段）。
4. 空 content 仍生成气泡（与 frontend 一致）。
5. 追加即 push；不做流式 token（Instance 只有完整的 `message` 事件）。

渲染规则：

| 角色 | 对齐 | 背景 | 文字 | 其他 |
| --- | --- | --- | --- | --- |
| user | 右 | 135° 渐变 `#6366f1` → `#4f46e5`，无边框 | `#0f172a` | 整行 max 85% 宽（frontend `.line`） |
| instance / other | 左 | `#1e293b`，1px `#334155` | `#f1f5f9` | 同上 |
| info | 左 | 无 | `#64748b`，12px | 全宽、无气泡、无角色标签 |

- 角色标签：气泡上方，12px 等宽、muted；仅 `show-role` 为真时渲染。
- 气泡：`padding: 6px 8px`、`border-radius: 3px`、`font-size: 14px`、行高 1.5；`wrap: word-wrap`；保留换行。
- 列表：`ListView`，左右留白 8px、行间距 6px（`ListView` 本身没有 padding 属性，留白放在 `MessageRow` 或外层容器上）；滚动条 `ScrollBarPolicy.as-needed`。
- 贴底：内容不足一屏时列表整体下移贴底；内容超过一屏时正常滚动。示意写法：

```slint
// ui/instance/conversation.slint（结构示意）
import { ListView } from "std-widgets.slint";
import { ConversationLine } from "../models.slint";
import { MessageRow } from "message-row.slint";

export component Conversation inherits Rectangle {
    in property <[ConversationLine]> lines;
    callback activity();

    vertical-stretch: 1;
    min-height: 0px;
    clip: true;

    list := ListView {
        y: parent.height - self.height;
        width: parent.width;
        height: min(self.content-height, parent.height);
        vertical-scrollbar-policy: ScrollBarPolicy.as-needed;
        for item in root.lines : MessageRow { line: item; }
    }

    public function scroll-to-bottom-if-near() {
        if (root.lines.length > 0) {
            // 等价于 frontend 的 scrollHeight - scrollTop - clientHeight < 50
            if (list.content-height + list.content-y - list.visible-height < 50px) {
                list.ensure-row-visible(root.lines.length - 1, ScrollBehavior.Instant);
            }
        }
    }
}
```

- 这个 `height/y` 贴底写法依赖 `content-height` 的语义，需在骨架阶段用 live-preview 验证；若不符合预期，退回 `Flickable + VerticalLayout { alignment: end; }`（不虚拟化，配合 1000 行上限仍可接受）。
- 自动滚动由 Rust 在 push 后的下一帧（0ms `slint::Timer`）调用 `invoke_scroll_to_bottom_if_near()`，确保新行已完成布局。不要在 Rust 里直接改 `content-y`。
- 用户上滚超过 50px 时不打扰；滚回底部后恢复贴底。
- ListView 的 `scrolled` 回调转成 `activity`，重置自动回被动计时。

空态：

- 无消息时就是空列表，不显示占位文案（frontend 同样只有空容器）。
- 被动态窗口尺寸保持 380×560，不随内容收缩，避免点击/拖动区域跳动；内容自适应高度留到后续版本。

历史与内存：

- 上限 `pet.max_lines`（默认 1000）；超出从头删除。删除后若原本贴底，保持贴底。
- 不做历史持久化；重启清空（与 frontend 刷新页面一致）。
- 断线/重连保留现有行；服务端不会重放旧事件，重连只恢复 data（state/statusData/modules）。

### 7.7 输入、状态栏与 Detail 入口

**composer**

- 布局：`HorizontalLayout { padding: 8px; spacing: 6px; }`；输入框 `horizontal-stretch: 1`；发送按钮固定 60px（frontend `width: 60px`）。
- 输入框：单行 `LineEdit`（IME、选区、剪贴板、撤销都交给它），字号 14px；placeholder 沿用 frontend 的 `Type message here...`；按钮文案 `发送`。
- 发送触发：`LineEdit.accepted`（Enter）与按钮 `clicked` 走同一个 `send`。
- 发送流程（控制器）：
  1. 读取 `draft`；
  2. `bus.invoke("message", [text])`，立即返回，不阻塞 UI；
  3. 清空 `draft`、重置自动回被动计时、下一帧贴底；
  4. 失败时把原文写回 `draft`，显示 3s `error-text`（如“发送失败：未连接”）。
- 空字符串：frontend 不做校验、直接发送；v1 保持协议一致，不在协议层拦截。若要禁用空发送，只在 UI 层判断。
- IME：不手动调用 winit 的 `set_ime_allowed`（Slint 自己管理，手动改会被覆盖）；中文输入、候选框、Enter 提交都要手工验证。
- Esc：走 `key-pressed` 冒泡（不是 capture），让输入法/输入框先有机会消费；没人消费时回被动，避免和输入法取消组合键打架。

```slint
// ui/instance/composer.slint（结构示意）
import { Button, LineEdit } from "std-widgets.slint";
import { Theme } from "../theme.slint";

export component Composer inherits Rectangle {
    in-out property <string> draft;
    callback send();
    callback activity();

    height: 48px;
    HorizontalLayout {
        padding: 8px;
        spacing: 6px;
        input := LineEdit {
            horizontal-stretch: 1;
            text <=> root.draft;
            placeholder-text: "Type message here...";
            font-size: Theme.text-sm;
            edited(text) => { root.draft = text; root.activity(); }
            accepted(text) => { root.send(); }
        }
        Button {
            width: 60px;
            text: "发送";
            clicked => { root.send(); }
        }
    }

    public function focus-input() { input.focus(); }
    public function clear-input-focus() { input.clear-focus(); }
}
```

- `LineEdit` 的 `focus()`/`clear-focus()` 来自组件的 `forward-focus`，可以直接从 Slint 调用；Rust 侧通过 `invoke_focus_input()` / `invoke_clear_input_focus()` 触发。
- 若后续发现 std `LineEdit` 的深色外观与主题冲突，可只在 `composer.slint` 内用 `TextInput` + 自绘边框替换；外部回调与属性不变。

**status-bar**

- 布局：高 24px；左 `tag`，随后 `statusData.type · statusData.message`，右侧 `Detail`。
- tag：`Idle` 用描边（边框 `#334155`、文字 `#94a3b8`）；`Run` 用主色填充（背景 `#6366f1`、文字 `#0f172a`）；12px、`padding: 2px 6px`、`radius: 2px`。
- `statusData` 为 null 时整段隐藏；过长用单行省略（`overflow: elide`）。
- `Detail`：12px、`#818cf8`；点击发出 `open-detail`，控制器转成 `AppCommand::OpenDetail { path, agent }`，由 WindowManager 打开 `inst@<path>@detail` 窗口。Detail 内容、Session 链接、模块摘要不在本节。
- **主窗口不渲染 modules**：与 frontend 当前行为一致（模块组件返回空）；模块摘要只在 Detail。后续若模块需要内联 UI，在 `InstanceModule` 增加 `inline_view()`，主窗口预留插槽（v1 不做）。

**状态映射**

- `running = data.state != "idle"`（frontend 的语义：非 idle 都显示 Run）。
- `status-type = statusData.type`、`status-message = statusData.message`；`meta` 不使用。
- `agent` 只保存，供 Detail 的 Session 链接使用。

### 7.8 桌宠状态机

```text
          toggle / tray / (notification)              Esc / 15s 无操作
Passive ───────────────────────────────▶ Active ───────────────────────┐
   ▲                                                                   │
   └───────────────────────────────────────────────────────────────────┘
Hidden ── toggle / tray ──▶ (show) Active
```

| 当前 | 事件 | 动作 |
| --- | --- | --- |
| Passive | hotkey / tray / notification | activate |
| Active | hotkey / tray | passivate |
| Active | Esc（未被输入法消费） | passivate |
| Active | 15s 无操作 | passivate |
| Active | 任意交互（输入、发送、滚动、点击、拖动） | 重置 15s 计时 |
| Hidden | hotkey / tray“激活对话” | `show()` → activate；其他 show 保持原模式 |
| 任意 | WM close request | pet：隐藏；normal：销毁 |

**activate**

1. 已激活则只重置计时并 `focus-input`，保证幂等。
2. 记录当前 X11 输入焦点（`x11rb::get_input_focus`，排除自身窗口），供 passivate 恢复。
3. `active = true`（Slint 属性）→ chrome 出现。
4. `with_winit_window`：`set_cursor_hittest(true)` → `focus_window()`。
5. `invoke_focus_input()`；启动/重启 15s 单次 `slint::Timer`。
6. `request_redraw()`。
7. 任何 winit 调用失败只记录日志，不改变 Slint 状态。

**passivate**

1. `invoke_clear_input_focus()`。
2. `active = false` → chrome 消失；停止计时器。
3. `set_cursor_hittest(false)`。
4. 恢复先前焦点（若仍存在）；失败则 `set_input_focus(None)` 并记录。
5. 清空 `prev_focus`。

顺序说明：先清焦点再关命中，避免“输入框已隐藏但仍能点击”。

**其他约定**

- **不因失焦立即回被动**：IME 候选窗、系统弹窗都可能让焦点短暂离开；只用 15s 计时与 Esc。
- **隐藏**：`hide()`，保留 Bus、模型和位置；隐藏时停止计时器。恢复时分两种：热键/托盘“激活对话”→ show + activate；其他 show（设置/程序恢复）→ 保持原模式，被动状态不抢焦点。
- **关闭请求**：`window.on_close_requested(|| CloseRequestResponse::HideWindow)`；普通窗口由 WindowManager 在 close 请求后销毁。
- **计时器**：`slint::Timer` 单次 15s；`auto_passive_secs = 0` 表示永不自动回被动。
- **启动**：`show()` 后立即执行一次 passivate（hittest/焦点），防止启动抢焦点；失败也继续运行。

### 7.9 激活入口与焦点交接

- **全局快捷键**（`global-hotkey`，默认 `Super+Shift+Y`）：`AppCommand::TogglePet`。注册失败时日志 + 依赖托盘，不影响窗口本身。
- **托盘**（`ksni`）：菜单“激活对话”发同一个 `TogglePet`；窗口隐藏则先 show。
- **通知点击**（可选）：notify-rust 的动作回调；不可靠时 v1 只保证通知出现，不承诺点击激活。
- **Dashboard 打开 pinned**：`WindowManager::open` 命中已有 pet，直接 activate（不新开普通窗）。
- **焦点交接**（X11）：
  - 激活前记录 `get_input_focus` 的窗口；激活时 `focus_window()` + `focus-input()`；
  - 失活时优先恢复记录窗口；失败则 `set_input_focus(None)` 并记录，避免把按键吞在桌宠里；
  - 不使用 `_NET_ACTIVE_WINDOW` 折腾 WM；直接 `set_input_focus` 是 best-effort，个别 WM 会覆盖；
  - x11rb 连接在 UI 线程持有；失败只禁用焦点交接，不影响其他功能。

### 7.10 位置、尺寸与 DPI

- **尺寸**：pet 用 `pet.width/height`（逻辑像素，默认 380×560）；normal 用窗口状态（默认 480×640，min 320×360）。
- **工作区**：
  1. x11rb 连接 → 屏幕 0；
  2. `_NET_WORKAREA`（CARDINAL 数组，按当前 desktop 取 4 元组）得到“整屏减去面板”的可用矩形；
  3. RandR `get_monitors`（≥1.5）得到各显示器矩形；`pet.monitor` 选择（默认 primary，也允许索引）；
  4. `usable = monitor ∩ workarea`；
  5. 任一步失败退回 winit `primary_monitor` / `current_monitor` 的矩形。
- **公式**（逻辑坐标；`offset` 是距右/下边缘的距离）：

  ```text
  x = usable.x + usable.width  - width  - offset_x
  y = usable.y + usable.height - height - offset_y
  ```

  默认 `offset_x = offset_y = pet.margin`（16）。
- **clamp**：保证至少 80×24 在可用区内；工作区比窗口还小则贴左上并允许超出。
- **拖动**：仅激活态 header 可拖；`TouchArea` 按下 → 回调 → winit `drag_window()`（X11 走 EWMH `_NET_WM_MOVERESIZE`，无 WM 时失败 → 日志，保留位置）。
- **保存**：
  - pet：`WindowEvent::Moved` 后 500ms 防抖，换算成 `offset_x/offset_y` 存 `[window-state.pet]`；退出时再存一次；
  - normal：保存绝对 `x/y/width/height/maximized` 到 `[window-state.instance."<path_key>"]`；
  - 写入采用临时文件 + rename，避免半截 TOML。
- **重新计算**：`Mapped`、`ScaleFactorChanged`、激活时重查工作区/显示器；用户正在拖动时不打断。
- **DPI**：`set_position(LogicalPosition)` / `set_size(LogicalSize)` 由 Slint 按 scale factor 换算；`_NET_WORKAREA`/RandR 是物理像素，除以 `window.scale_factor()` 转逻辑。X11 按全局 scale factor 处理；多显示器不同缩放是已知限制。
- **Wayland**：`set_position` 不可用；pet 退化为普通窗口，不做贴角/穿透/全局热键（v1 仅 X11）。

### 7.11 透明、穿透与 X11 降级

**事实与边界（Slint 1.19.1）**

- Slint 1.19.1 的 winit 后端在 `WinitWindowAdapter::window_attributes()` 里对 Linux 路径固定 `with_transparent(true)`（macOS 另有覆盖逻辑）；X11 下 winit 会优先选 depth-32 的 TrueColor visual（找不到时退回父窗口 visual，此时透明会失效）。透明效果来自 `Window.background: transparent` + 卡片自身 alpha，不需要额外 winit 调用。
- `no-frame` / `always-on-top` 是 Slint `Window` 属性，winit 后端分别映射到 `set_decorations(false)` 与 `WindowLevel::AlwaysOnTop`。

**穿透**

- `with_winit_window(|w| w.set_cursor_hittest(false))`；winit 在 X11 上用 XShape 把 input shape 置空，事件落到下层窗口；恢复时传 `true`。
- 调用时机：窗口创建后（`Mapped` 或首次拿到 winit window）。拿不到就 0ms 定时器重试，最多 10 次；仍失败则日志并保持可交互（降级，不崩溃）。
- 穿透只影响鼠标，不影响键盘：失活必须清输入焦点并恢复外部焦点，否则按键会被桌宠吞掉（§7.8）。
- `pet.click_through = false` 时跳过 `set_cursor_hittest`，用于调试。

**合成器**

- 通过 x11rb 检查 `_NET_WM_CM_S<screen>` 的 selection owner；没有合成器时把 `compositing = false`：
  - 卡片改用不透明的 `Theme.bg`；
  - 记录一次警告（“透明不可用，已降级”可在 Settings 显示，Settings 不在本节）。
- 没有合成器时 ARGB 窗口的透明区域可能显示黑块；不透明卡片可规避。

**其他 X11 hints（可选，失败不影响主流程）**

- `_NET_WM_STATE_SKIP_TASKBAR` / `_SKIP_PAGER`：仅 `pet.show_in_taskbar = false` 时设置，桌宠不进任务栏/分页器；需要窗口 id（`window.window_handle()` + `raw-window-handle 0.6`）。
- `_NET_WM_STATE_STICKY`：所有桌面可见（WM 支持不一）。
- 已有 `always-on-top`，一般不必再设 `_NET_WM_STATE_ABOVE`。

**Wayland / 无 WM**

- 检测 `WAYLAND_DISPLAY` 或 winit 后端名；Wayland 下禁用位置锚定/穿透/全局热键，按普通窗口打开并提示。
- 无 WM（裸 X）时 `drag_window`、置顶、`_NET_WORKAREA` 都可能失效；位置 clamp 到屏幕并记录日志。

### 7.12 配置与持久化

```toml
[pet]
enabled = true
pinned_instance = "linghe"      # inst 名；路径为 ["inst", "linghe"]
passive_opacity = 0.55          # 0.2..1.0
auto_passive_secs = 15          # 0 = 不自动回被动
width = 380                     # 逻辑像素，v1 固定
height = 560
margin = 16                     # 默认贴角间距
max_lines = 1000
click_through = true
show_in_taskbar = false
monitor = "primary"             # "primary" | 索引字符串，如 "1"

[window-state.pet]
offset_x = 16                   # 距工作区右/下边缘
offset_y = 16

[window-state.instance."inst,linghe"]
x = 120
y = 90
width = 480
height = 640
maximized = false
```

- 文件：`dirs::config_dir()/yuluo-client/config.toml`；窗口状态建议单独 `window-state.toml`，避免配置保存覆盖窗口状态。
- 窗口状态 key：`path.join(",")`；含逗号的 key 用 TOML 引号。
- 载入时 clamp；`passive_opacity`、`auto_passive_secs`、`max_lines` 做范围校验。
- 保存：500ms 防抖 + 退出时 flush；原子写入。
- 修改配置后：尺寸/透明度/超时即时生效（属性更新）；`pinned_instance`/`enabled` 需重启（v1）。

### 7.13 通知边界

Instance 窗口只负责“发不发”的判断，投递由 `notifications.rs` 负责：

- 条件：`notifications.enabled` && 角色为 `instance` &&（pet 处于 Passive 或窗口隐藏）&& 当前没有对该实例的输入焦点 && 冷却（同一实例 2s 内最多 1 条）。
- 不通知：user/info/other、普通窗口、激活态、发送失败、模块事件。
- 内容：标题 `yuluo · <实例名>`；正文为 content 截断 120 字符（换行→空格）。
- 投递：`std::thread::spawn` 或 `spawn_blocking` 调用 notify-rust；失败只记录日志，绝不阻塞 UI。
- 点击：v1 不承诺；若实现，复用 `TogglePet`/activate。

### 7.14 错误、空态与恢复

| 情况 | 行为 |
| --- | --- |
| 未连接 / attach 失败 | 窗口照常显示空对话；active 下状态仍为 Idle；发送失败走 inline 错误 |
| data 解析失败 | 保留上一次有效 `InstanceData`；日志带 path；不清空对话 |
| message 事件格式错误 | 跳过该条并日志；不影响后续消息 |
| invoke 失败 | 恢复草稿 + 3s `error-text`；不插入本地乐观消息（与 frontend 一致：只等事件） |
| 拿到 winit window 失败 | 穿透/置顶/拖动降级；窗口仍可用 |
| x11rb 连接失败 | 位置退回 winit monitor；穿透仍走 winit；跳过焦点交接与 hints |
| 无合成器 | `compositing = false`，不透明卡片；日志一次 |
| 工作区获取失败 | 用 winit monitor 尺寸，margin 照常 |
| 位置超出工作区 | clamp；pet 位置写回 offset |
| 重复打开同一 path | 聚焦已有窗口；不重复 attach |
| 字体缺失 | 用 Slint 默认字体；等宽标签可能退化 |
| 热键注册失败 | 日志 + 托盘入口；窗口功能不受影响 |

### 7.15 线程、生命周期与性能

- **所有权**：`InstanceWindowView` 持有 `InstanceWindow`、`Timer`、Bus 引用、`VecModel`。回调一律 `ui.as_weak()`；异步任务不持有组件强引用。
- **Bus**：窗口创建时 `attach(path)`，销毁时 `detach`。Detail 与主窗共享同一 path，由引用计数保证只有一个真实订阅。
- **数据/事件**：tokio 侧 → `mpsc<UiEvent>` → `slint::invoke_from_event_loop` → UI 线程更新属性/模型（§11）。
- **批量**：普通消息逐条 push 即可；若同一帧收到 >10 条，合并成一次 push 批次（控制器内 16ms 缓冲），避免布局抖动。
- **贴底**：每次追加后 0ms Timer 调用 `scroll-to-bottom-if-near`；不要在 Rust 里直接操作 `content-y`。
- **被动性能**：没有动画、没有 token 流；只有新消息才重绘。切换 active 只改属性，不重建窗口。
- **隐藏**：停计时器、保留模型与 Bus；重新显示不重新 attach。
- **内存**：`max_lines` 上限 + 模型裁剪；不缓存原始 JSON（只保留解析后的 `InstanceData`）。
- **退出**：保存窗口状态 → 停计时器 → detach → 隐藏/关闭窗口。

### 7.16 Rust 接口形态

```rust
pub enum Shape { Pet, Normal }

pub struct InstanceWindowView {
    ui: InstanceWindow,
    path: Vec<String>,
    shape: Shape,
    bus: BusHandle,
    lines: std::rc::Rc<slint::VecModel<ConversationLine>>,
    data: InstanceData,                 // 最近一次成功解析
    mode: PetMode,                      // Passive / Active（normal 恒 Active）
    auto_passive: slint::Timer,
    error_timer: slint::Timer,
    save_timer: slint::Timer,
    prev_focus: Option<u32>,            // x11rb window id
}

impl InstanceWindowView {
    pub fn new(ctx: &AppContext, path: Vec<String>, shape: Shape) -> anyhow::Result<Self>;
    pub fn apply_data(&mut self, raw: InstanceData);
    pub fn append_message(&mut self, msg: &InstanceMessage);
    pub fn activate(&self);
    pub fn passivate(&self);
    pub fn toggle(&self);
    // focus / show / hide / save_state / restore_state 走 View trait，避免重名
}

impl View for InstanceWindowView {
    fn window(&self) -> &slint::Window;
    fn is_persistent(&self) -> bool { matches!(self.shape, Shape::Pet) }
    // show/hide/focus/save_state/restore_state 同 §6.1
}
```

- `InstanceViewFactory` 依据 `path == pinned` 与 `pet.enabled` 选择 `Shape`；`inventory` 注册方式沿用 §6.1。
- 新增命令/事件（示意）：

```rust
enum AppCommand {
    TogglePet,
    ActivatePet,
    OpenDetail { path: Vec<String>, agent: Vec<String> },
    SendMessage { path: Vec<String>, text: String },
}

enum UiEvent {
    BusData { path_key: String, data: Value },
    BusEvent { path_key: String, event: String, args: Vec<Value> },
    Pet(PetCommand),
}
```

- 文件分工：
  - `mod.rs`：`View` 实现、创建顺序、回调注册；
  - `controller.rs`：Bus 绑定、data/event 应用、状态映射；
  - `model.rs`：role 归一化、分组、裁剪；
  - `pet.rs`：winit 调用（hittest/focus/drag），winit 相关全部集中于此；
  - `placement.rs`：工作区、offset、clamp、DPI；
  - `x11.rs`：x11rb 连接、workarea/monitors/compositor/focus/hints。

### 7.17 实施步骤（Instance）

1. **依赖与后端**：改 Cargo features；启动显式选 winit；创建空 pet 窗口（无边框/置顶/透明/贴右下角）。
   - 完成标志：`cargo run` 看到半透明空窗；点它下面的图标能穿透。
2. **Slint 壳**：theme/models/instance-window/conversation/message-row/composer/status-bar；用 mock 8 行消息校准排版；用 `SLINT_LIVE_PREVIEW=1 cargo run --features slint/live-preview` 对照 frontend（见 `client/AGENTS.md`）。
   - 完成标志：静态渲染与 `Instance.css` 的字号/间距/颜色一致；长文本换行正常。
3. **数据接入**：Bus attach、`InstanceData` 解析、`message` 事件、`invoke("message")`、错误提示。
   - 完成标志：真实实例上收发正常；断线/重连不崩。
4. **状态机**：hotkey/tray 命令接入口、activate/passivate、焦点交接、15s 计时、Esc、hide/show、close request。
   - 完成标志：§7.18 的 3/7/10 通过。
5. **位置与持久化**：workarea/RandR/DPI/clamp、拖动 offset、500ms 防抖、重启恢复、合成器检测降级。
   - 完成标志：§7.18 的 8/9 通过。
6. **两种壳与入口**：normal 窗口、WindowManager 单例、Dashboard 打开 pinned 激活 pet、Detail 命令、通知边界、任务栏 hints。
   - 完成标志：§7.18 的 6/11/12/13 通过。
7. **收尾**：日志、README/AGENTS 更新（若需要）、手工回归。
   - 完成标志：§7.18 全通过，无 panic/警告刷屏。

### 7.18 手工验收清单（Instance）

1. `cargo check`、`cargo build`、`cargo run` 通过（无阻塞性警告）。
2. 启动：pet 出现在主屏工作区右下角、距边 16px；半透明、无边框、置顶；不抢焦点；被覆盖的桌面图标仍可点击（穿透）。
3. 热键激活：chrome 出现、透明度恢复 1.0、输入框自动聚焦；中文 IME 输入、候选框、Enter 发送、按钮发送都正常。
4. 消息渲染：user 右对齐主色气泡；instance/other 左对齐深色气泡；连续同角色只显示一次标签；info 为 muted 小字、无气泡；行宽不超过 85%；`\n` 保留。
5. 自动滚动：贴底时新消息自动滚到底；向上滚 >50px 后新消息不打扰；滚回底部后恢复。
6. 状态栏：idle/run 标签正确切换；statusData 显示 `type·message`；过长省略；Detail 打开 `inst@<path>@detail` 窗口。
7. Esc 与 15s：Esc 回被动；15s 无操作回被动；输入/滚动/发送都会重置计时；被动后输入框消失。
8. 拖动与持久化：激活态可拖 header 移动；重启后位置按 offset 恢复；125%/150% 缩放下贴角与尺寸正确。
9. 无合成器降级：无合成器时不透明、无黑块、穿透仍可用、日志有提示。
10. 关闭与恢复：WM 关闭请求只隐藏 pet；托盘/热键能重新显示；普通窗口关闭销毁并 detach。
11. 断线重连：断线不崩；重连后 data 恢复；发送失败提示并恢复草稿；历史对话保留。
12. 通知：被动时 instance 消息发通知；激活态/普通窗/user/info 不发；2s 冷却生效。
13. 多实例：Dashboard 打开 pinned → 激活 pet；打开其他实例 → 普通窗；重复打开只聚焦；pet 不重复创建。
14. 性能：被动状态空闲 CPU 接近 0；1000 行时滚动/追加流畅；无内存持续增长。
15. 日志：X11/热键/合成器失败都有一致性提示，不刷屏。

### 7.19 风险与备选（Instance）

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| X11 无合成器 | 透明变黑块 | 检测 `_NET_WM_CM_S0`，降级不透明；§7.11 |
| 被动状态焦点未释放 | 按键被桌宠吞掉 | 记录/恢复 X11 焦点；失败则日志；§7.9 |
| IME 与 Esc 冲突 | 组合输入被取消 | Esc 走冒泡不 capture；必要时改用可读 `preedit-text` 的自定义输入组件 |
| 多显示器/工作区 | pet 贴错屏 | RandR + `_NET_WORKAREA`；不支持时退主屏并提示 |
| `unstable-winit-030` 变动 | 升级破坏编译 | 锁 `~1.19`；winit 调用集中 `pet.rs`；升级前跑 §7.18 |
| 无 WM / 无 EWMH | 拖动/置顶失效 | 降级普通窗口；拖动可改手动 `set_position`（备选） |
| 长 URL/无空格文本 | 溢出气泡 | word-wrap + 必要时 Rust 插入零宽空格；或 elide |
| ListView 贴底写法 | 布局偏差 | 骨架期 live-preview 验证；退回 Flickable + `alignment: end` |
| 消息洪峰 | UI 卡顿 | 16ms 合并、`max_lines` 上限、不重排全量 |
| 启动抢焦点 | 打断用户 | show 后立即 passivate/恢复焦点；§7.8 |
| 字体缺失 | 视觉退化 | 默认字体兜底；不阻塞功能 |
| 全局热键被占用 | 无法激活 | 托盘兜底；Settings 中提示（范围外） |

### 7.20 待验证点（骨架阶段优先做）

| 待验证点 | 验证方式 | 不通过时的备选 |
| --- | --- | --- |
| `ListView` 贴底写法（`content-height` + `height/y` 绑定） | live-preview：2 条、20 条、200 条消息分别看是否贴底/可滚动 | 退回 `Flickable + VerticalLayout { alignment: end; }` |
| `LineEdit.focus()` / `clear-focus()` 从外部组件调用 | 骨架里热键激活后直接输入 | 用 `FocusScope` 包裹并 `forward-focus`，或换 `TextInput` |
| std `LineEdit` 在深色卡片上的外观 | 目测截图 | 只在 `composer.slint` 内改自绘 `TextInput` |
| Esc 与中文 IME 组合键 | 输入拼音未上屏时按 Esc | 改 capture + 读取 `preedit-text` 为空才切被动（自定义输入组件） |
| `with_winit_window` 首次可用时机 | 启动日志打点；观察是否需要重试 | 0ms 定时器重试 / `on_winit_window_event(Mapped)` |
| 无合成器与工作区变化 | 临时让合成器检测返回 false；改分辨率/面板高度 | 不透明降级；位置 clamp 到 monitor |
| `always-on-top` + 空 input shape 的 WM 行为 | 在目标 WM（如 i3/KDE/XFCE）实测 | 退回普通置顶窗 + 手动定位 |

## 8. 视图实现要点

### Dashboard

- 订阅 `["agent"]` 与 `["inst"]`。
- 显示 Agents actives、Instances 列表、连接状态、设置入口。
- 点击列表项调用 `WindowManager::open`。
- 主窗口关闭时隐藏到托盘；提供“退出”按钮。

### Instance

- **完整设计见 §7**；本节只保留实现对照。
- 订阅实例 path，解析 `InstanceData`（§5.4）；事件 `message` 追加对话；输入 `bus.invoke("message", text)`。
- 角色 user/instance/info（+ 未知角色兜底），渲染规则见 §7.6。
- 状态栏显示 idle/run 与 `statusData`；Detail 只发 `OpenDetail` 命令（§7.7）。
- pet/normal 两种壳由 `ViewFactory` 决定；穿透、焦点、位置、降级见 §7.8–§7.11。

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
| 桌面通知 | `notify-rust`，仅 pet 实例 `role == "instance"` 新消息且被动/隐藏时发送（§7.13） |
| 工作区 | `x11rb` 读取 `_NET_WORKAREA` + RandR monitors；失败退回 winit monitor（§7.10） |
| 窗口控制 | `slint::winit_030::WinitWindowAccessor` + winit 0.30；需 `unstable-winit-030`；穿透 `set_cursor_hittest`、拖动 `drag_window`（§7.11） |
| 焦点交接 | `x11rb` `get_input_focus`/`set_input_focus`，失活时恢复外部窗口（§7.9） |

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

# ---- Instance 桌宠（本次重点，语义见 §7.12）----
[pet]
enabled = true
pinned_instance = "linghe"      # inst 名；路径为 ["inst", "linghe"]
passive_opacity = 0.55          # 0.2..1.0
auto_passive_secs = 15          # 0 = 不自动回被动
width = 380                     # 逻辑像素，v1 固定
height = 560
margin = 16                     # 默认贴角间距
max_lines = 1000
click_through = true
show_in_taskbar = false
monitor = "primary"             # "primary" | 索引字符串，如 "1"

# ---- 窗口状态（也可单独放 window-state.toml）----
[window-state.pet]
offset_x = 16                   # 距工作区右/下边缘
offset_y = 16

[window-state.instance."inst,linghe"]
x = 120
y = 90
width = 480
height = 640
maximized = false
```

- 配置用 `toml`；窗口状态建议单独 `window-state.toml`，避免配置保存覆盖窗口状态。
- 窗口状态 key 为 `path.join(",")`；含逗号的 key 必须加 TOML 引号（如 `[window-state.instance."inst,linghe"]`）。
- 窗口移动/缩放用 winit 事件过滤监听，500ms 防抖后保存；pet 存相对右下角的 offset，普通窗存绝对 rect。
- 启动时加载配置，clamp 到当前工作区；退出时 flush；写入用临时文件 + rename。
- 载入时对 `passive_opacity`、`auto_passive_secs`、`max_lines` 做范围校验。

## 11. 线程与 UI 桥接

- `main` 创建 tokio runtime（multi-thread），Slint 事件循环留在主线程。
- 网络/集成任务通过 `mpsc` 发送 `UiEvent`；UI 桥用 `slint::invoke_from_event_loop` 投递。
- UI 回调通过 `AppContext` 发送 `AppCommand` 或 `runtime.spawn`，不阻塞 UI。
- token/消息更新使用 `Arc<Mutex<...>>` 或每窗口独立合并器，按时间片刷新。
- 所有窗口组件用 `Weak` 捕获，避免 tokio 任务延长窗口生命周期。
- Instance 专用：data/event 都进入 UI 线程后再读写 Slint；自动回被动、错误提示、保存防抖都用 `slint::Timer`（只在 UI 线程创建），不要从 tokio 任务直接碰组件或定时器。

## 12. 实施阶段

1. **骨架**：重命名 crate、build.rs、`ui/app.slint`、theme、日志、配置、WindowManager。
2. **协议层**：消息枚举、WS 连接、重连、心跳、Bus、RPC、强类型模型。
3. **基础视图**：Dashboard、Instance、Settings。
4. **功能视图**：AgentSession、Memory Explorer、Module Detail。
5. **扩展机制**：InstanceModule trait、inventory 注册、emotion/memory 模块、UnknownModule。
6. **桌宠窗口**：透明/无边框/置顶/右下角、鼠标穿透、激活/自动回被动、位置持久化。
7. **系统集成**：托盘、全局快捷键、单实例、通知。
8. **收尾**：窗口状态持久化、错误提示、README/AGENTS 更新、手工验收。

Instance 窗口的细化实施顺序与每步完成标志见 §7.17；上面第 3、6 步以 §7.17 为准。其余视图的阶段顺序不变。

## 13. 验收标准

- `cargo check`、`cargo build`、`cargo run` 通过。
- 启动后能连接 `ws://127.0.0.1:5172/api/ws`，Dashboard 显示 agents/instances。
- **Instance 窗口逐条通过 §7.18 清单**：消息收发与角色渲染、自动滚动、状态栏/Detail、Esc 与 15s 回被动、拖动与位置恢复、无合成器降级、断线重连、通知边界、多实例策略。
- AgentSession 的 context/token/debug 操作正常。
- Memory Explorer 能列目录、读记忆、执行 memorize/compact。
- Module Detail 能列出模块并打开模块窗口；未知模块有兜底显示。
- 设置修改后能保存并生效（URL 重连、快捷键重注册）。
- 托盘菜单、全局快捷键、单实例可用；通知仅 pet 的 `instance` 新消息。
- 退出重开能恢复窗口位置/尺寸与配置（pet 用相对右下角的 offset，普通窗用绝对 rect）。
- 无自动化测试要求，但关键路径需手工验证。

## 14. 风险与备选

跨视图的共性风险；Instance 专项风险见 §7.19。

| 风险 | 应对 |
| --- | --- |
| 托盘宿主缺失 | 关闭主窗口改为退出，避免进程失联 |
| 后端只允许一个 WS 客户端 | 单实例；检测频繁断线并提示可能被其他客户端占用 |
| Slint 组件非 Send/Sync | 所有 Slint 组件只在 UI 线程创建/使用，tokio 只传数据 |
| inventory 仅编译期 | 满足当前高扩展性；未来动态插件再替换工厂加载方式 |
| 多实例桌宠堆叠 | 默认只 pinned instance 做桌宠，其余普通窗口 |
| Wayland | 明确 v1 仅支持 X11；Wayland 下禁用穿透/全局快捷键并提示 |

## 15. 本次范围外

- Dashboard / AgentSession / Memory Explorer / Module Detail / Settings 的 UI 与交互（保留第 8 节草案）。
- 托盘菜单的具体构建、全局快捷键注册细节、单实例、通知投递实现；Instance 侧只定义触发条件与命令边界（§7.13）。
- 模块窗口内容与模块注册机制（§6 原草案不变；主窗口内联模块 UI 明确不做）。
- 后端协议变更；只按 `protocol/` 与 frontend 观察到的形状解析，不参考 `backend/`。
- 自动化测试；仍以 `cargo check/build/run` + §7.18 手工清单为准。
