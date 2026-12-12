# yuluo 技术文档

本目录用于记录仓库中**已经落地**的技术实现，目标是让后续维护者能快速回答三个问题：

1. 这段代码解决什么问题、边界在哪里？
2. 某个行为（窗口、协议、配置）在哪个文件里实现？
3. 改动时有哪些不变量、容易踩的坑和未完成项？

## 先读什么

| 你的目标 | 建议阅读 |
| --- | --- |
| 第一次接触客户端 | [client/overview.md](client/overview.md) |
| 改 Instance 窗口的交互/样式 | [client/instance-window.md](client/instance-window.md) |
| 改托盘 / 配置界面 | [client/overview.md](client/overview.md) 与 [client/configuration.md](client/configuration.md) |
| 调 WebSocket / 协议 / 消息收发 | [client/transport.md](client/transport.md) 与 [reference/instance-protocol.md](reference/instance-protocol.md) |
| 调 X11 穿透、贴角、焦点、热键 | [client/x11-and-placement.md](client/x11-and-placement.md) |
| 改配置项、窗口位置持久化 | [client/configuration.md](client/configuration.md) |
| 本地开发、跑起来、排查问题 | [client/development.md](client/development.md) |
| 改代码前找入口和注意事项 | [client/maintenance.md](client/maintenance.md) |
| 确认哪些还没做 | [client/known-limitations.md](client/known-limitations.md) |
| 没有后端时联调 | [client/examples/stub_ws.py](client/examples/stub_ws.py) |

## 文档覆盖范围

- **深度覆盖**：`client/` 当前已实现的托盘、Instance 窗口（桌宠/普通窗口）、配置界面及其依赖（WebSocket 客户端、数据模型、X11 集成、配置、窗口状态）。
- **作为契约参考**：`protocol/` 中的 TypeScript 类型、`frontend/src/comps/Instance.*` 的交互语义。文档引用它们来解释“客户端在复刻什么”，但不把它们当作本仓库客户端代码的一部分。
- **不覆盖**：`backend/` 的内部实现；`frontend/` 其它视图（Dashboard / AgentSession / Memory 等）；尚未实现的通知、单实例、通用多视图窗口管理（Dashboard 等）。
- **设计稿**：`client/client-rust-slint-plan.md` 是 Instance 窗口的详细设计稿，其中部分内容（ListView、LineEdit、通知、WindowManager）尚未按原方案实现。以本文档和实际代码为准；设计稿顶部有实现状态说明。

## 代码即事实

- 文档基于 2026-12-12 的 `client/` 工作树编写。相对提交 `127a989 client: instance`，工作树里还有这些未提交改动：
  - `client/src/windows/instance/` 按职能拆成多个文件：`mod.rs` 只留 `InstanceView` 结构体与 `InstanceEvent`，实现分散在 `lifecycle.rs`、`callbacks.rs`、`window.rs`、`events.rs`、`expiry.rs`、`activation.rs` 以及原有的 `hotkey.rs`/`model.rs`/`pet.rs`/`placement.rs`/`x11.rs`；
  - 新增消息自动移除（`[pet]` 的 `message_auto_remove`，默认 60s，到期向上淡出后删除），`ConversationLine` 因此多了 `deadline`/`leaving` 两个 UI 内部字段；
  - 新增托盘、普通 Instance 窗口、配置界面：`src/app.rs`（窗口注册表/托盘/实例列表）、`src/tray/`、`src/icon.rs`、`src/windows/config/`；
  - `client/ui/instance/composer.slint` 的发送按钮仍被注释，**当前只能按 Enter 发送**；
  - `client/ui/instance/message-row.slint` 的 user 气泡文字色仍是 `Theme.text`。
  这些差异记录在 [known-limitations.md](client/known-limitations.md)。
- 行为、默认值、错误文案以代码为准。代码变化时请同步对应文档；如果来不及，至少更新本页和 `known-limitations.md`。
- 文档中的 Markdown 链接相对当前文档；文中裸写的源码路径（如 `src/config.rs`、`ui/theme.slint`）默认相对 `client/`，跨目录时会写明 `client/...`、`protocol/...`。

## 仓库映射

| 目录 | 作用 | 与本文档的关系 |
| --- | --- | --- |
| `client/` | Rust + Slint 桌面客户端（托盘 + Instance 窗口 + 配置界面） | 深度覆盖 |
| `protocol/` | 前后端共用的 TypeScript 协议类型 | 作为 wire 数据形状的参考 |
| `frontend/` | React/Vite 前端，Instance 的交互基准 | 作为行为参考 |
| `backend/` | 服务端（WebSocket、实例/模块等） | 未覆盖；客户端只通过 `/api/ws` 交互 |

## 术语表

| 术语 | 含义 |
| --- | --- |
| Instance | 一个实例（例如 `linghe`），在协议里的 path 通常是 `["inst", name]` |
| pet shell | 桌宠形态：无边框、置顶、透明、右下角贴角、被动时鼠标穿透 |
| normal shell | 普通原生窗口形态：有系统边框，始终显示输入区/状态栏；从托盘`实例`菜单打开（`Shell::Window`） |
| passive / active | 桌宠的两种状态；passive 只显示对话且鼠标穿透，active 显示标题/状态/输入框 |
| path / path_key | path 是 `Vec<String>`；path_key 是客户端内部用的 `path.join(",")`，仅用于本地匹配，不上线 |
| attach / detach | 订阅/取消订阅某个服务端 path 的 data 与 event |
| click-through | 鼠标穿透；X11 下通过 XShape 的空 input shape 实现 |
| workarea | 桌面可用区域（`_NET_WORKAREA`），已扣除面板/任务栏 |
| offset | 桌宠右下角贴角的偏移，表示距工作区右边缘/下边缘的距离，单位逻辑像素 |
| compositor | 桌面合成器；决定透明窗口能否正确显示 |
| 服务端 / WS | 本仓库的 yuluo 服务端；客户端通过 `ws://127.0.0.1:5172/api/ws` 连它 |

## 文档维护规则

- **行为变更**：改窗口状态机、热键、配置默认值、协议字段时，至少同步本页相关入口 + 对应专题页。
- **新增配置项**：必须同时更新 [configuration.md](client/configuration.md) 的字段表和 [maintenance.md](client/maintenance.md) 的“新增配置”步骤。
- **协议字段变更**：先改 `protocol/`，再同步 [reference/instance-protocol.md](reference/instance-protocol.md) 与 Rust `client/src/client/protocol.rs`，最后跑一遍手动验收。
- **完成一个 TODO**：从 [known-limitations.md](client/known-limitations.md) 删除对应行，并在相关专题页补实现说明。
- **不建议**在文档里写大段会漂移的行号；优先写函数名、结构体名、标识符和文件路径。
