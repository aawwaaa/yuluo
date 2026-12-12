# Client 架构总览

本文说明 `client/` 如何启动、线程如何划分、数据如何从 WebSocket 流到 Slint，以及各模块的职责。Instance 窗口的具体交互见 [instance-window.md](instance-window.md)，协议见 [transport.md](transport.md) 和 [instance-protocol.md](../reference/instance-protocol.md)。

## 1. 定位与边界

当前客户端是**托盘 + 多窗口**的 Rust + Slint 应用：

- 托盘常驻：左键/右键弹出同一份原生菜单（`实例` / `配置` / `退出`），菜单条目由 `["inst"]` 的实例列表驱动。
- 桌宠窗口：`pet.enabled = true` 时创建，默认 passive；`false` 时只留托盘。
- 普通 Instance 窗口：从托盘`实例`子菜单按需打开（非 pet），一个实例最多一个窗口，关闭即从注册表摘掉。
- 配置窗口：读改写回 `config.toml`，字段表在代码里定义（`windows/config/fields.rs`）。
- 一个进程只连接一个 WebSocket；除 `["inst"]` 外，每个打开的窗口各自 attach 自己的 `["inst", name]`。
- 没有通用 `WindowManager`/视图注册，也没有通知/单实例锁。
- 输入只发 `message` 方法，输出只处理 `data` 和 `message` 事件；服务端的 `call` 由 Bus 上注册的 handler 处理（见 transport）。

这些边界是理解代码的前提：设计稿里的 `ViewFactory`、`inventory`、模块窗口都还未实现；`Bus` 与引用计数已落在 `ClientBus` 上。

## 2. 运行形态

```text
┌───────────────────────────── UI 主线程 ─────────────────────────────┐
│ Slint 事件循环 (winit X11)                                           │
│  ├─ App（Rust 控制器，src/app.rs）：窗口注册表 / 托盘 / 实例列表        │
│  ├─ AppTray（ui/tray/tray.slint，Slint SystemTrayIcon，Linux=ksni）    │
│  ├─ InstanceView × N（pet 壳 0/1 个 + 普通窗口若干）                  │
│  │   └─ slint::Timer × 4：pump / auto-passive / error / save         │
│  ├─ ConfigView（ui/config/，字段表见 windows/config/fields.rs）       │
│  ├─ GlobalHotKeyManager（X11）/ KGlobalAccel（KDE Wayland）     │
│  └─ x11rb 连接（工作区/显示器/焦点/合成器）                           │
└───────────────▲──────────────────────────────┬──────────────────────┘
                │ InstanceEvent (std mpsc)     │ Command (tokio unbounded)
                │                              ▼
┌───────────────┴──────────────── tokio 运行时（多线程） ───────────────┐
│ client::connection::run                                              │
│  ├─ tokio-tungstenite WebSocket                                      │
│  ├─ attached: Vec<Vec<String>>                                       │
│  ├─ pending: HashMap<id, PendingCall { tag, responder }>             │
│  └─ 重连/心跳/服务端消息分发                                          │
└──────────────────────────────────────────────────────────────────────┘
```

关键约束：

- Slint 组件只能在 UI 线程创建/修改；tokio 任务**不直接碰** `InstanceWindow`。
- 网络事件通过消息通道传递；UI 定时器每 33ms 拉取一次 `InstanceEvent`。全局热键的 KGlobalAccel/X11 回调经 Slint 的 `invoke_from_event_loop`/`upgrade_in_event_loop` 回 UI 线程。
- 实例列表（`["inst"]` 的 data）在 tokio 线程到达，经 `invoke_from_event_loop` 回到 UI 线程后更新托盘菜单模型（`App::current()` 取 UI 线程上的唯一实例）。
- 回调/定时器闭包只捕获 `Weak<InstanceView>` / `Weak<ConfigView>`，避免 Timer→View 的强引用环。
- `X11` 连接、`GlobalHotKeyManager`、`Timer` 都留在 UI 线程；KGlobalAccel 信号在独立线程监听，但只通过 Slint API 回到 UI。
- 窗口关闭不能在自己的回调里直接 Drop 组件：`App` 用 `invoke_from_event_loop` 延后到本轮事件之后，再把窗口从注册表移除。

## 3. 依赖与特性

详见 `client/Cargo.toml`。当前核心依赖：

| 依赖 | 用途 | 注意 |
| --- | --- | --- |
| `slint` 1.19 | UI、事件循环、Timer、VecModel、系统托盘 | `default-features = false`；必须启用 `unstable-winit-030` 才能访问 winit 0.30，启用 `system-tray` 才有 `SystemTrayIcon`（Linux 走 ksni），见 [x11-and-placement.md](x11-and-placement.md) |
| `resvg` 0.49 | 把 `icon.svg` 渲染成托盘图标 | 未启用 svg 解码特性，所以自己光栅化 |
| `slint-build` 1.19 | 编译 `ui/app.slint` | `build.rs` 固定入口 |
| `tokio` 1.x | WebSocket 任务 | multi-thread runtime |
| `tokio-tungstenite` 0.28 | WS 客户端 | 纯 `ws://`，未启用 TLS 相关逻辑 |
| `global-hotkey` 0.7 | 全局快捷键 | X11/非 KDE Wayland 走 XGrabKey |
| `zbus` 5 | KDE Wayland 全局快捷键 | KGlobalAccel，组件 `yuluo/toggle_pet` |
| `x11rb` 0.13（feature `randr`） | 工作区、显示器、焦点、合成器 | 需要独立于 winit 的 X 连接 |
| `raw-window-handle` 0.6 | 从 winit 窗口取 X11 window id | 版本必须和 winit 的 rwh_06 对齐 |
| `serde` / `serde_json` / `toml` | 协议与配置 | 注意 camelCase |

Rust edition 2024，当前工具链 1.100（见 `rustc --version`）。

## 4. 目录与职责

```text
client/
├─ Cargo.toml / build.rs          # 依赖与 Slint 构建入口
├─ icon.svg                       # 托盘图标源文件（resvg 运行时渲染）
├─ ui/
│  ├─ app.slint                   # 导出所有顶层组件/结构（窗口、托盘、配置）
│  ├─ theme.slint                 # 颜色、字号、间距、圆角令牌
│  ├─ models.slint                # InstanceRole、ConversationLine
│  ├─ instance/
│  │  ├─ instance-window.slint    # Window 根：两种壳、Esc、布局
│  │  ├─ conversation.slint       # Flickable + 贴底 + scroll 状态
│  │  ├─ message-row.slint        # 角色标签/气泡/info 行
│  │  ├─ status-bar.slint         # Idle/Run、statusData、Detail
│  │  └─ composer.slint           # TextInput +（当前注释的）发送按钮
│  ├─ tray/tray.slint             # SystemTrayIcon + 声明式 Menu（实例/配置/退出）
│  └─ config/config-window.slint  # 配置窗口：左配置组 + 右字段（ConfigGroup/ConfigField）
└─ src/
   ├─ main.rs                     # 后端选择、配置、tokio、App::start、事件循环
   ├─ app.rs                      # App：窗口注册表、托盘、实例列表、退出
   ├─ icon.rs                     # icon.svg → Slint Image（resvg）
   ├─ config.rs                   # config.toml / window-state.toml
   ├─ tray/mod.rs                 # AppTray 组件封装（图标、show）
   ├─ client/
   │  ├─ protocol.rs              # ClientMessage/ServerMessage/InstanceData/InstanceManagerData
   │  └─ connection.rs            # WS 任务、重连、心跳、ClientHandle/ClientBus
   └─ windows/
      ├─ mod.rs                   # 导出 InstanceView / Shell / ConfigView
      ├─ instance/
      │  ├─ mod.rs                # InstanceView 结构体/字段、InstanceEvent、Shell
      │  ├─ lifecycle.rs          # new/start/save_now：订阅、建窗、首次定位、启动顺序
      │  ├─ callbacks.rs          # Slint 回调接线、错误提示与 3s 自动消失
      │  ├─ window.rs             # winit 窗口事件、贴角刷新、Moved 防抖保存
      │  ├─ events.rs             # 事件通道 drain、data/message 渲染、发送
      │  ├─ expiry.rs             # 消息到期淡出与移除（deadline/leaving、fix_show_role）
      │  ├─ activation.rs         # passive/active 状态机、点击穿透、焦点交接
      │  ├─ hotkey.rs             # 全局快捷键（KGlobalAccel / XGrabKey）
      │  ├─ model.rs              # role 归一化、内容换行规范化、ConversationLine 构造
      │  ├─ pet.rs                # winit 调用：hittest/focus/drag/window id/fallback monitor
      │  ├─ placement.rs          # 工作区、贴角公式、offset 换算
      │  └─ x11.rs                # x11rb：_NET_WORKAREA、RandR、合成器、输入焦点
      └─ config/
         ├─ mod.rs                # ConfigView：工作副本、分组切换、校验、保存
         ├─ callbacks.rs          # Slint 回调接线
         └─ fields.rs             # 配置组/字段表（get/set 函数对）
```

职责边界：

- `client/` 只负责“把服务端的 data/event 变成 Slint 状态”，不负责其他视图。
- `windows/instance/` 按职能拆分：attach/启动顺序在 `lifecycle.rs`，数据流在 `events.rs`，消息生命周期在 `expiry.rs`，状态机在 `activation.rs`，原生窗口事件与贴角刷新在 `window.rs`，Slint 回调与错误提示在 `callbacks.rs`；`mod.rs` 只保留结构体、字段、`InstanceEvent` 和模块声明。
- 只有 `lifecycle.rs` 知道“何时 attach / 何时 detach / 启动时如何定位”；passive/active 的唯一入口是 `activation.rs`。
- `pet.rs`、`placement.rs`、`x11.rs` 是平台细节；修改窗口平台行为应优先落在这三处，不要把 winit/x11rb 调用散落到 `events.rs`/`activation.rs` 等 UI 逻辑里。
- `model.rs` 是纯数据转换，不依赖 Slint 组件，便于单独测试（当前没有单测）。
- `app.rs` 是唯一的窗口注册表：谁开着、托盘点了什么、实例列表有什么都在这里；它只在 UI 线程被调用。
- `windows/config/fields.rs` 是配置界面的“字段表”——代码里定义什么，界面就显示什么；新增配置项时同步这里（见 [configuration.md §7](configuration.md#7-新增--修改配置项)）

## 5. 启动与退出

### 启动顺序（`main.rs` + `App::new/start`）

1. 构造 winit 事件循环 builder，并在 Linux 上调用 `with_x11()` 强制 X11。
2. `slint::BackendSelector` 选择 `winit` 后端。
3. `Config::load()`、`WindowState::load()`；文件缺失/损坏时回退默认值。
4. 创建 tokio multi-thread runtime，启动 `client::spawn(runtime.handle(), url)`。
5. `App::new`（`app.rs`）：
   - `client.attach(["inst"])` 拿实例管理 Bus；
   - 注册 `on_data`：解析 `InstanceManagerData { instances: [[name, path]] }`，经 `invoke_from_event_loop` 回 UI 线程更新托盘菜单模型。
6. `App::start`：
   - 创建托盘 `AppTray`（图标由 `icon::tray_icon()` 渲染 `icon.svg`），接线 `activate-requested` / `open-instance` / `open-config` / `quit`，`show()`；
   - `pet.enabled = true` 时创建 `InstanceView`（`Shell::Pet`）并 `start`；
   - 托盘和桌宠都不可用时，退回打开 `pinned_instance` 的普通窗口，避免进程不可见。
7. 普通窗口 / 配置窗口都在用户操作时按需创建（`App::open_instance` / `App::open_config`），并登记到 `App` 的注册表。
8. `slint::run_event_loop()` 进入事件循环；可见的托盘会一直撑住事件循环，关掉最后一个窗口不会退出进程。
9. `run_event_loop` 返回后 `App::shutdown()`：保存桌宠 offset、`client.close()`。

### InstanceView 内部启动（`lifecycle.rs`）

- `InstanceView::new`：
  - 建立 `std::sync::mpsc::channel::<InstanceEvent>()`；
  - 计算 path（pet：`["inst", pinned_instance]`；窗口：`["inst", name]`）与 path_key；
  - `client.attach(path)` 取得 `ClientBus`，并在 Bus 上注册 data / message 监听；
  - 创建 `InstanceWindow`，连接 X11，检测 compositor；
  - 设置 `pet` / `active` / `compositing` / `passive-opacity` / lines 模型 / 文本状态；
  - 根据 pet/window 选择尺寸，`set_size`；pet 再计算工作区并 `set_position`；
  - 记录启动时的 X11 焦点（用于失活恢复）。
- `InstanceView::start`：
  - 注册 Slint 回调（`callbacks.rs`）与 `on_winit_window_event`（`window.rs`）；
  - pet 下注册全局热键；注册失败则后续以 active 态启动；
  - 设置 close 处理：pet 隐藏；普通窗口调用 `close_hook`（由 `App` 延后移除）；
  - 启动 33ms pump Timer（`events.rs::start_pump_timer`），`show()`；
  - pet 下执行首次 `passivate`（进入被动、关闭鼠标命中、恢复外部焦点），或 debug 环境强制 `activate`。

### 退出

- **托盘 `退出`**：`App::quit()` → 保存桌宠 offset、`client.close()`、`slint::quit_event_loop()`；`run_event_loop` 返回后 `shutdown()` 再保存一次。
- **普通窗口 / 配置窗口**：WM 关闭请求 → `CloseRequestResponse::HideWindow` + `close_hook`；`App` 用 `invoke_from_event_loop` 延后把窗口从注册表里移除，进程继续运行。
- **pet 壳**：WM 关闭请求 → 只隐藏，托盘还能重新激活。
- **进程结束**：`InstanceView` 的 `ClientBus` 在 Drop 时释放引用，Bus teardown 后向 client 任务发送 `detach(path)`；`Hotkey` 的 Drop 会 `KGlobalAccel setInactive`；SIGINT/SIGTERM/SIGHUP 有单独的清理线程（`hotkey.rs`）。

## 6. 数据流

### 6.1 服务端 → UI

```mermaid
sequenceDiagram
    participant WS as tokio WS task
    participant CH as std mpsc<InstanceEvent>
    participant P as UI pump (33ms)
    participant V as InstanceView
    participant U as Slint InstanceWindow
    WS->>CH: Connected / Data / Message / Disconnected / SendError
    loop 每 33ms
        P->>CH: try_recv()
        CH-->>P: InstanceEvent
        P->>V: handle_instance_event()
        V->>U: set_running / set_status_* / lines.push()
    end
```

- `InstanceEvent::Data`：Bus 的 `on_data` 回调里解析为 `InstanceData`，更新 `running` 与 `status-type/status-message`；解析失败保留上一次有效数据。
- `InstanceEvent::Message`：Bus 的 `on("message")` 回调里取 `args[0]` 解析 `InstanceMessage`，追加到 `VecModel<ConversationLine>`。
- `InstanceEvent::SendError`：`InvokeFuture` 失败时投递；如果草稿为空则恢复上一次发送的文本，显示 3 秒错误。
- `Connected/Disconnected`：当前只打印日志，不改变窗口可见状态。
- pump 每帧在排空事件后调用 `expiry::expire_lines()`：到期的行先标记淡出，动画播完再从模型删除（见 [instance-window.md §5.1](instance-window.md#51-消息自动移除)）。

### 6.2 UI → 服务端

```text
TextInput accepted（Enter；发送按钮当前被注释）
  └─ InstanceView::on_send()
       ├─ 记录 last_sent
       ├─ ClientBus::invoke("message", [text]) → runtime.spawn 等待 InvokeFuture
       │    └─ Command::Invoke → client task → WS invoke
       ├─ 清空 draft、重新聚焦输入框
       └─ 强制贴底 + 重置自动回被动计时
```

`InvokeFuture` 在 tokio runtime 上 await；失败时把 `InstanceEvent::SendError` 投递回 UI 线程（见 transport）。

### 6.3 实例列表 → 托盘菜单

```
WS data ["inst", instances: [[name, path]]]
  └─ App::manager.on_data（tokio 线程）
       └─ slint::invoke_from_event_loop → App::current()（UI 线程）
            ├─ instance_names：给 App 自己用
            └─ instance_models: VecModel<SharedString> → AppTray.instances
                 └─ Slint 的 Menu 里 for name in instances 自动重建原生菜单
```

菜单条目点击走 `open-instance(name)` → `App::open_instance`：
已有窗口则 `show_and_focus`；否则新建 `InstanceView`（`Shell::Window`）并登记。

## 7. 关键类型

| 类型 | 位置 | 说明 |
| --- | --- | --- |
| `App` | `src/app.rs` | 窗口注册表 / 托盘 / 实例列表 / 退出 |
| `Shell` | `src/windows/instance/mod.rs` | `Pet` / `Window { instance }` 两种窗口壳 |
| `InstanceManagerData` | `src/client/protocol.rs` | `["inst"]` 的 data：`instances: [[name, path]]` |
| `ConfigView` | `src/windows/config/mod.rs` | 配置窗口控制器：工作副本、提交校验、保存 |
| `GroupSpec` / `FieldSpec` | `src/windows/config/fields.rs` | 配置组与字段表（label/help/类型/get/set） |
| `ConfigGroup` / `ConfigField` | `ui/config/config-window.slint` | 配置窗口的行模型 |
| `Config` / `PetConfig` / `ConnectionConfig` | `src/config.rs` | TOML 配置，带默认值与范围校验 |
| `WindowState` / `PetWindowState` | `src/config.rs` | 仅保存 pet offset |
| `ClientHandle` | `src/client/connection.rs` | 连接句柄：attach 返回 `ClientBus`、连接事件、close |
| `ClientBus` | `src/client/connection.rs` | 一个 path 的句柄：data / on / on_data / invoke / func |
| `InstanceEvent` | `src/windows/instance/mod.rs` | 网络回调 → UI 的事件枚举；drain 与处理在 `events.rs` |
| `InstanceData` / `StatusData` / `InstanceMessage` | `src/client/protocol.rs` | 线上数据形状 |
| `InstanceView` | `src/windows/instance/mod.rs` | 控制器；持有 UI、模型、定时器、X11、配置。`impl` 按职能分散在同目录子模块 |
| `ConversationLine` / `InstanceRole` | `ui/models.slint`（Rust 侧由 `include_modules!` 生成） | Slint 模型行 |
| `Rect` / `PhysRect` | `placement.rs` / `x11.rs` | 逻辑/物理矩形 |

```mermaid
classDiagram
    App *-- InstanceView
    App *-- ConfigView
    App *-- AppTray
    App *-- VecModel_SharedString
    InstanceView *-- InstanceWindow
    InstanceView *-- VecModel_ConversationLine
    InstanceView *-- X11
    InstanceView *-- Timer
    InstanceView *-- ClientBus
    ClientBus --> ClientHandle
```

## 8. 生命周期与所有权

- `main` 持有 `Rc<App>`；`App` 持有托盘、桌宠、普通窗口表、配置窗口。
- `InstanceView` 持有 `InstanceWindow`；Slint 回调、4 个 Timer、`on_winit_window_event` 都只捕获 `Weak<InstanceView>`；由 `self_weak` 在 `start` 中初始化。普通窗口的 `close_hook` 只捕获 `Weak<App>` + 实例名。
- 窗口注册表用 `Rc` 强引用；移除窗口必须经由 `invoke_from_event_loop` 延后，不能在自己的回调里 Drop。
- 实例列表的跨线程回调不能捕获 `Rc<App>`（不是 Send），统一用线程局部的 `App::current()`。
- `ClientHandle` 是 `Clone` 的发送端；`InstanceView` 持有 `ClientBus`，Drop 时释放引用（Bus teardown 后发送 detach）；client task 检测到命令通道关闭后退出。
- `X11`（内部是 `RustConnection`）只在 UI 线程创建和使用；不要跨线程传。
- `VecModel<ConversationLine>` 由 `Rc` 持有，UI 与控制器共享同一模型；push/remove 必须发生在 UI 线程。
- 消息到期用 `InstanceView::epoch`（`std::time::Instant`，在 `new` 中创建）作为单调时钟零点，deadline 存在 `ConversationLine.deadline`，不依赖墙钟。

## 9. 与设计稿的差异

| 设计稿 | 当前实现 | 原因/影响 |
| --- | --- | --- |
| 多 path / 多窗口订阅 | `ClientBus` 支持任意 path 与引用计数；每个普通窗口各 attach 自己的 `["inst", name]`，托盘再 attach `["inst"]` | 通用视图仍未实现 |
| `WindowManager` / `ViewFactory` / inventory | `App` 里手写窗口注册表（桌宠 + 实例窗口 + 配置窗口） | 其他视图未实现 |
| `invoke_from_event_loop` 推送 | 网络事件用 std mpsc + 33ms Timer 轮询；全局热键用 `invoke_from_event_loop`/`upgrade_in_event_loop` | 网络事件量小、实现简单；热键需要跨线程回 UI，见 [x11-and-placement.md](x11-and-placement.md#8-全局快捷键) |
| `ListView` | `Flickable + VerticalLayout` | 先保证贴底/交互；虚拟化留待后续 |
| `LineEdit` | 自绘暗色 `TextInput` | 原生 LineEdit 在深色卡片上是浅色，观感不一致 |
| 托盘 | 用 Slint 1.19 的 `SystemTrayIcon` + 声明式 `Menu`（Linux 走 ksni） | 图标由 resvg 渲染 `icon.svg` |
| 通知/单实例 | 未实现 | 见 known-limitations |

## 10. 延伸阅读

- 窗口与交互：[instance-window.md](instance-window.md)
- 托盘与配置界面：见本文 §2/§4/§6.3 与 [configuration.md](configuration.md)
- WebSocket 与事件：[transport.md](transport.md)
- X11 平台细节：[x11-and-placement.md](x11-and-placement.md)
- 配置：[configuration.md](configuration.md)
- 开发与调试：[development.md](development.md)
- 修改指南：[maintenance.md](maintenance.md)
