# yuluo Client（Rust + Slint）

yuluo 的桌面客户端：托盘 + Instance 窗口（桌宠 / 普通窗口）+ 图形化配置。

## 已实现

- 通过 WebSocket（`ws://127.0.0.1:5172/api/ws`）连接实例服务：`["inst"]` 拿实例列表，`["inst", <name>]` 订阅 data/event。
- 托盘：图标由 `icon.svg` 渲染（Slint 内置 `SystemTrayIcon`，Linux 走 StatusNotifierItem/ksni）。
  - 原生菜单：`实例`（列出所有实例，点开对应普通窗口）、`配置`、`退出`；KDE 下左键/右键都弹这份菜单。
  - 若宿主发送 Activate（左键），有桌宠则激活桌宠。
- 桌宠窗口：无边框、置顶、右下角贴角、被动态半透明/鼠标穿透、激活态显示输入区与状态栏。
- `Super+M` 切换被动/激活；Esc 或 `auto_passive_secs` 无操作回被动；失活时恢复先前 X11 焦点。KDE Wayland 下通过 KGlobalAccel 注册。
- 普通窗口：托盘菜单里点实例打开（480×640，标题 `inst@<name>`）；重复点聚焦已有窗口，关闭后从注册表摘掉。
- 配置界面：左栏配置组（连接 / 桌宠），右栏字段（输入框 / 勾选框），保存写回 `config.toml`；文件里缺的字段用默认值补齐后照样显示。
- 消息渲染：按 `protocol/message.ts` 的 `ContentObject` 渲染文本、数组、图片与文件/外部内容；图片从 `res`（后端同源地址、本地文件或 data URI）加载并显示，文件名与 tags 叠在图片左下角，不显示 `res` 路径；文件卡片展示名称、描述、标签，不显示 file 类型、`res`、`ref`；点击图片或文件卡片会用浏览器打开 `res`；user 右侧主色气泡、instance/other 左侧深色气泡、info 灰色小字；连续同角色只显示一次标签；自动贴底。
- 消息自动移除：每条消息 `message_auto_remove` 秒后向上淡出并从列表移除（默认 60s，0 = 不移除）。
- 多模态输入框（Composer）：文本与图片/文件附件按顺序内联显示；支持拖入文件到落点（悬停时显示虚线插入符），也支持功能按钮右键菜单的“插入文件”（系统文件选择器，可多选，图片按图片插入，其余按文件插入）与“Detail”；文件通过 `POST /api/res-upload/<name>` 上传，上传过程中在输入框上方显示文件名、进度条与取消按钮，此时 Enter 不发送；发送时按顺序拼成 `protocol/message.ts` 的 `ContentObject` 并 `invoke("message", [content])`，失败时恢复草稿与附件并提示。
- 输入框有焦点时不自动进入 passive；功能按钮左键与菜单里的“全屏”目前是占位方法。
- 位置持久化：桌宠距右下角的 offset 保存到 `window-state.toml`，重启恢复并 clamp 到 `_NET_WORKAREA`。
- `pet.enabled = false` 时不创建桌宠窗口，只留托盘（适合“托盘常驻 + 按需开窗”）。

## 未实现

Dashboard / AgentSession / Memory / Module Detail / Settings / 通知投递 / 单实例 / 通用 WindowManager。Detail 按钮目前给出“尚未实现”提示。

## 构建与运行

要求 Linux X11（XWayland 可用）。winit 后端被强制为 X11。

```sh
cd client
cargo build
cargo run
```

开发时可以用实时预览（改 `.slint` 后自动重载，见 `AGENTS.md`）：

```sh
SLINT_LIVE_PREVIEW=1 cargo run --features slint/live-preview
```

调试：

- debug 构建下设置 `YULUO_DEBUG_ACTIVE=1` 可直接以激活态启动；
- 用独立的配置目录测试，避免写入真实配置：

```sh
XDG_CONFIG_HOME="$PWD/target/xtest" cargo run
```

退出：托盘菜单的 `退出`（会先保存桌宠位置）。

## 配置

`~/.config/yuluo-client/config.toml`（也可以直接用托盘菜单的“配置”界面改）：

```toml
[connection]
url = "ws://127.0.0.1:5172/api/ws"
auto_reconnect = true

[pet]
enabled = true
pinned_instance = "linghe"   # 桌宠展示的实例，路径为 ["inst", "linghe"]
passive_opacity = 0.2        # clamp 到 0.2–1.0（默认值 0 加载时同样被抬到 0.2）
auto_passive_secs = 15       # 0 = 不自动回被动
width = 380
height = 560
margin = 16
max_lines = 500
click_through = true
show_in_taskbar = false      # 已解析，暂未使用
monitor = "primary"
message_auto_remove = 60     # 每条消息多少秒后自动移除；0 = 不移除
```

所有字段都有默认值，文件里缺字段不会报错；配置界面保存时会写全所有字段。
窗口位置保存在同目录的 `window-state.toml`。配置里窗口/桌宠相关的改动需要重启进程生效。
