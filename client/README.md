# yuluo Client（Rust + Slint）

yuluo 的桌面客户端，当前实现 **Instance 窗口**（桌宠形态）。

## 已实现

- 通过 WebSocket（`ws://127.0.0.1:5172/api/ws`）连接实例服务，订阅 `["inst", <name>]` 的 data/event。
- 桌宠窗口：无边框、置顶、右下角贴角、被动态半透明/鼠标穿透、激活态显示输入区与状态栏。
- `Super+M` 切换被动/激活；Esc 或 15s 无操作回被动；失活时恢复先前 X11 焦点。KDE Wayland 下通过 KGlobalAccel 注册，按键由 KWin 消费，不会透给焦点应用。
- 消息渲染：user 右侧主色气泡、instance/other 左侧深色气泡、info 灰色小字；连续同角色只显示一次标签；自动贴底。
- 消息自动移除：每条消息 `message_auto_remove` 秒后向上淡出并从列表移除（默认 60s，0 = 不移除）。
- 发送：输入框 + 发送按钮/Enter，调用 `invoke("message", [text])`；失败时恢复草稿并提示。
- 位置持久化：距右下角的 offset 保存到 `window-state.toml`，重启恢复并 clamp 到 `_NET_WORKAREA`。
- 配置：`~/.config/yuluo-client/config.toml`（见下）。
- `pet.enabled = false` 时以普通原生窗口启动（用于没有桌宠的场景）。

## 未实现

Dashboard / AgentSession / Memory / Module Detail / Settings / 托盘 / 通知投递 / 多视图 WindowManager。Detail 按钮目前给出“尚未实现”提示。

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

调试：debug 构建下设置 `YULUO_DEBUG_ACTIVE=1` 可直接以激活态启动。

## 配置

`~/.config/yuluo-client/config.toml`：

```toml
# 每条消息 append 后多少秒自动移除；0 = 不自动移除
message_auto_remove = 60

[connection]
url = "ws://127.0.0.1:5172/api/ws"

[pet]
enabled = true
pinned_instance = "linghe"   # inst 名，路径为 ["inst", "linghe"]
passive_opacity = 0.55
auto_passive_secs = 15       # 0 = 不自动回被动
width = 380
height = 560
margin = 16
max_lines = 500
click_through = true
monitor = "primary"
```

窗口位置保存在同目录的 `window-state.toml`。
