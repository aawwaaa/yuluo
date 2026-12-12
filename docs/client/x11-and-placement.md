# X11 窗口集成：贴角、穿透、焦点、热键

本文覆盖 `client/` 与 X11/winit 打交道的部分。Instance 的交互行为见 [instance-window.md](instance-window.md)。

实现位置：

- `src/main.rs`：强制 winit X11 后端
- `src/windows/instance/x11.rs`：x11rb 查询工作区/显示器/合成器/焦点
- `src/windows/instance/placement.rs`：工作区与贴角计算
- `src/windows/instance/pet.rs`：winit 窗口操作（hittest/focus/drag/window id）
- `src/windows/instance/activation.rs`：状态机中的点击穿透/焦点编排
- `src/windows/instance/window.rs`：winit 窗口事件、贴角刷新与位置持久化

## 1. 为什么强制 X11

当前实现依赖：

- `_NET_WORKAREA` / RandR 贴角；
- XShape 鼠标穿透；
- `global-hotkey` 的 XGrabKey；
- x11rb 的输入焦点读写。

这些能力在 Wayland 下要么不可用，要么语义不同。因此 `main.rs` 在创建后端前构造 winit `EventLoopBuilder`，Linux 上调用 `with_x11()`：

```rust
let mut event_loop_builder = slint::winit_030::winit::event_loop::EventLoop::<
    slint::winit_030::SlintEvent,
>::with_user_event();
#[cfg(target_os = "linux")]
{
    use slint::winit_030::winit::platform::x11::EventLoopBuilderExtX11;
    event_loop_builder.with_x11();
}
slint::BackendSelector::new()
    .backend_name("winit".into())
    .with_winit_event_loop_builder(event_loop_builder)
    .select()?;
```

影响：

- 在 Wayland 桌面上会通过 XWayland 创建 X11 窗口；只要 `DISPLAY` 可用就能运行。
- 纯 Wayland、没有 XWayland 的环境会启动失败。
- 文档中所有窗口行为都以 X11/XWayland 为前提。

## 2. 窗口属性、透明与合成器

`ui/instance/instance-window.slint` 中：

```slint
no-frame: pet;
always-on-top: pet;
background: transparent;
```

- pet：无边框、置顶；Slint 的 winit 后端把 `no-frame` 映射到 `set_decorations(false)`，`always-on-top` 映射到 `WindowLevel::AlwaysOnTop`。
- normal：保留系统装饰，不置顶。
- 窗口本身是透明的；pet 的卡片用 `Theme.bg.with-alpha(...)` 绘制透明度。

Slint 1.19.1 的 winit 后端在 Linux 下创建窗口时使用 `with_transparent(true)`；X11 会优先选 depth-32 TrueColor visual（找不到则回退父 visual，此时透明失效）。**不需要**在应用代码里额外请求透明。

### 合成器检测

`X11::compositing()` 查询当前 screen 的 `_NET_WM_CM_S<screen>` selection owner：

- owner 非 0 → `compositing = true`：卡片使用 `passive-opacity` alpha + 3px 圆角。
- owner 为 0 → `compositing = false`：卡片使用不透明 `Theme.bg`、圆角 0。
- 查询失败/atom 不存在 → 保守按 true 处理。

注意：`compositing = false` 时 `pet.passive_opacity` 不起作用（这是刻意的降级）。代码当前不会为“无合成器”打印警告，只通过视觉变化体现；排查时看窗口是否完全不透明且没有圆角。

### XWayland 说明

在 KWin Wayland 会话里，XWayland 的 root 不一定有 `_NET_WM_CM_S0` owner，因此可能被判为无合成器，显示为不透明卡片。这在当前实现中属于预期降级，不代表透明逻辑失效。

## 3. 鼠标穿透（click-through）

实现：`pet.rs::set_hit_test` 调用 `winit::Window::set_cursor_hittest(enabled)`。

- X11 下 winit 通过 XShape 把窗口的 **input shape** 设为空/完整矩形。
- passive 且 `pet.click_through = true` → `enabled = false`，鼠标事件落到下层窗口。
- active 或 `click_through = false` 或 normal 壳 → `enabled = true`。
- `with_winit_window` 在窗口尚未创建时返回 `None`，`set_hit_test` 返回 false；控制器把 `attr_retries` 设为 30，由 `events.rs::pump` 每 tick 重试一次（约 1 秒预算），成功则清零。
- 失败不会崩溃，窗口保持可交互（降级）。

**穿透只影响鼠标，不影响键盘。** 如果 passive 时窗口仍持有键盘焦点，用户在其他窗口打字会被桌宠吞掉。因此 passive 还会：

1. `invoke_clear_input_focus()`；
2. 通过 x11rb 把输入焦点恢复给 `prev_focus`，没有再设 `None`。

验证方法（XShape input shape）：

```sh
# 找到窗口 id
DISPLAY=:0 xwininfo -root -tree | grep 'inst@inst,linghe'
# 然后用 python3 + libXext 查询 ShapeInput（kind=2）
```

```python
import ctypes
x11 = ctypes.cdll.LoadLibrary("libX11.so.6")
xext = ctypes.cdll.LoadLibrary("libXext.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
xext.XShapeGetRectangles.restype = ctypes.c_void_p
xext.XShapeGetRectangles.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int,
                                     ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
d = x11.XOpenDisplay(None)
count = ctypes.c_int(0); order = ctypes.c_int(0)
xext.XShapeGetRectangles(d, 0xYOUR_WINDOW_ID, 2, ctypes.byref(count), ctypes.byref(order))
print("input shape rects:", count.value)   # passive 应为 0，active 应为 1
```

## 4. 工作区与右下角贴角

### 数据来源

`placement::logical_workarea` 的优先级：

1. x11rb 连接当前 screen；
2. `_NET_WORKAREA`（CARDINAL 数组，按 `_NET_CURRENT_DESKTOP` 取对应的 4 元组，最多读 32 个值）；
3. RandR `get_monitors(root, true)` 拿到显示器矩形；`pet.monitor` 选择：
   - 纯数字字符串（如 `"1"`）→ 该索引，越界回退第一个；
   - 其他（默认 `"primary"`）→ `primary == true` 的显示器，否则第一个；
4. `usable = workarea ∩ monitor`；没有交集时用 workarea；
5. 任一步失败 → `pet::fallback_workarea`：winit `current_monitor`（或第一个）的位置/尺寸，**不扣面板**。

物理像素转逻辑像素：除以 `window.scale_factor()`（Slint 窗口的全局 scale factor）。

### 位置公式

```text
x = usable.x + usable.width  - width  - offset_x
y = usable.y + usable.height - height - offset_y
```

然后按工作区 clamp：

- 工作区比窗口大：`x ∈ [work.x, work.right - width]`（高度同理）；
- 工作区比窗口小：贴 work 左上并允许超出；
- 最后四舍五入到整数逻辑像素。

`offset_x/offset_y` 默认来自 `pet.margin`（16），之后从 `window-state.toml` 恢复（见配置文档）。

### DPI 与刷新

- `Window::set_size(LogicalSize)` / `set_position(LogicalPosition)` 由 Slint 按 scale factor 换算；
- 初始定位在 `show()` 之前完成（Slint 会缓存到窗口属性）；
- `Resized`、`ScaleFactorChanged` 会调用 `window.rs::refresh_placement()` 重新计算并 clamps；
- X11 按全局 scale factor 处理；多显示器不同缩放未适配。

### 多显示器

- 目前选择一个显示器（primary 或索引），窗口完全放在该显示器的工作区内。
- `pet.monitor` 改了之后需要重启（配置只在启动时读取）。
- 如果 RandR 不可用，窗口会落在 workarea（通常覆盖整屏）的右下角，可能在非主屏上；这是已知限制。

## 5. 位置持久化

- 启动：`WindowState.pet.offset_x/offset_y` 存在则用，否则用 `pet.margin`。
- `window.rs::on_winit_window_event` 收到 `WindowEvent::Moved`：
  - 仅 pet 处理；
  - 用当前 `work` 和 scale factor 把物理坐标换算成逻辑坐标；
  - `offset = work.right - (x + width)`、`work.bottom - (y + height)`；
  - 写入内存后启动 500ms 单次 Timer，到期 `save_now()`。
- 退出前 `main` 再 `save_now()` 一次。
- 保存文件是 `window-state.toml`，内容只有 `[pet] offset_x/offset_y`；normal 壳的几何不保存。
- 写入采用“同目录临时文件 + rename”，避免半截 TOML。
- offset 可能是负数（用户把窗口拖出工作区），保存时不做 clamp；下次启动由 `pet_position` clamp。
- `window.rs::refresh_placement()` 也会 `set_position`，这会触发 Moved；其计算出的 offset 与当前一致，因此不会造成漂移。

验证：

```sh
DISPLAY=:0 xprop -root _NET_WORKAREA _NET_CURRENT_DESKTOP
DISPLAY=:0 xrandr --listmonitors
DISPLAY=:0 xwininfo -root -tree | grep 'inst@inst,linghe'
```

## 6. 拖动

- 只有 pet active 时显示 24px header；header 的 `TouchArea` 在 pointer down 时调用 `drag-window` 回调。
- Rust `pet::drag` 调 winit `Window::drag_window()`。X11 下这走 EWMH `_NET_WM_MOVERESIZE`，由窗口管理器接管移动。
- 只有返回 `Err` 才会打印“拖动窗口失败”；WM 忽略请求时没有错误，窗口也不会移动（当前没有手动拖动兜底）。
- 在 XWayland + KWin 下用合成事件测试时，WM 可能忽略 `_NET_WM_MOVERESIZE`；真实 X11 会话应重新手工验证。失败时的备选方案是按下后跟踪指针并手动 `set_position`（尚未实现）。
- header 拖动不会重置自动回被动计时（`drag-window` 回调没有调用 `note_activity`）。

## 7. 焦点交接

实现：`X11::focused_window` / `window_exists` / `set_input_focus` + `activation.rs` 的 `activate/passivate`。

- 启动时（`show()` 之前）记录当前输入焦点为 `prev_focus`。
- activate 时读取当前焦点；如果不是本窗口则覆盖 `prev_focus`。
- passivate 时：
  - `prev_focus` 仍存在 → `set_input_focus(Some(prev))`；
  - 否则 `set_input_focus(None)`（focus 窗口 id 0，`InputFocus::NONE`）。
- `set_input_focus(Some)` 使用 `InputFocus::PARENT` 作为 revert_to，时间戳 `CURRENT_TIME`。
- 这是 best-effort：个别 WM 会覆盖直接 XSetInputFocus；没有使用 `_NET_ACTIVE_WINDOW`。
- `pet::window_id` 从 winit `window_handle()` 的 `Xlib`/`Xcb` raw handle 取 window id；获取失败只影响“排除自身”的判断，不影响其他功能。
- X11 连接失败时整个焦点交接跳过；键盘焦点可能仍留在窗口上，属于降级。

## 8. 全局快捷键

- 默认硬编码 `Super+M`（Qt 编码 `0x1000004D`；X11 为 `Modifiers::SUPER + Code::KeyM`）。只在 pet shell 下初始化。
- 后端按会话选择：
  - **KDE Wayland**（`XDG_SESSION_TYPE=wayland` 且 `XDG_CURRENT_DESKTOP` 含 `KDE`）：`src/windows/instance/hotkey.rs` 注册到 `org.kde.kglobalaccel`（组件 `yuluo`，动作 `toggle_pet`）。
    - `setShortcut` 使用 `SetPresent`：首次使用 Super+M，之后 autoload `kglobalshortcutsrc` 中用户保存的键，可在系统设置里修改。
    - 后台线程监听 `/component/yuluo` 的 `globalShortcutPressed`，只处理 `toggle_pet`，经 `slint::invoke_from_event_loop` 触发 `hotkey-toggle`。
    - KWin 在合成器层消费按键，焦点 Wayland 应用收不到 `m`；这是这里不能用 XGrabKey 的原因。
    - 正常退出（Drop）以及 SIGINT/SIGTERM/SIGHUP 会 `setInactive` 释放抓取；SIGKILL 无法清理。
  - **X11 / 其它桌面**：`global-hotkey` 0.7 的 XGrabKey。
    - `GlobalHotKeyManager` 由 `hotkey.rs::Hotkey` 持有，保存在 `InstanceView.hotkey`（`RefCell<Option<Hotkey>>`）里，不能 drop；注册成功后为 `Some(Hotkey)`。
    - 事件走 `GlobalHotKeyEvent::set_event_handler`，只处理 `HotKeyState::Pressed`；回调在 X11 线程，用 `Weak<InstanceWindow>::upgrade_in_event_loop` 回 UI 线程，再触发 `hotkey-toggle`（已 active 则 passive，否则 show+activate）。
    - `set_event_handler` 是进程级、只能生效一次；调用后 `GlobalHotKeyEvent::receiver()` 不再收到事件。
- **为什么 KDE Wayland 不走 XGrabKey**：KWin 默认 `[Xwayland] XwaylandEavesdrops=Combinations`，会把带修饰键的组合复制给 XWayland（让 X11 全局快捷键能触发），同时仍发给焦点 Wayland 窗口；X11 grab 只能吞掉 XWayland 那一份，拦不住发给 Wayland 应用的 `m`。
- 注册失败：记录日志并回退到 X11 后端；仍然失败则 `hotkey = None`，窗口以 active 启动，Esc 和自动回被动都被禁用。
- 当前没有 `config.toml` 配置项；KDE 下改键走系统设置（快捷键配置保留在 `kglobalshortcutsrc` 的 `[yuluo]` 段）。

## 9. 其它窗口行为

- `always-on-top` 由 Slint 设置；WM 可能忽略。
- 跨桌面（粘性）：pet 窗口 `show()` 成功后由 `X11::set_all_desktops` 设置 `_NET_WM_DESKTOP = 0xFFFFFFFF`——先直接写 CARDINAL 属性，再向 root 发同名 client message（EWMH 规定的改法）；失败只记日志，不阻断启动。桌宠因此在所有工作区可见，但仍会出现在任务栏/alt-tab。
- 任务栏提示（`_NET_WM_STATE_SKIP_TASKBAR`）**尚未实现**；配置里的 `pet.show_in_taskbar` 只被解析，没有使用。
- normal 壳关闭走 `slint::quit_event_loop()`；pet 壳关闭只隐藏。
- 没有窗口缩放/最大化逻辑；pet 尺寸由配置决定，normal 固定 480×640 但 WM 可能允许拖动边框（未设置 min/max）。

## 10. 故障排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 启动报平台/后端错误 | 没有 `DISPLAY` 或 XWayland 不可用 | 确认 X11/XWayland；本项目强制 X11 |
| 透明变黑/全不透明 | 无合成器或 XWayland 无 `_NET_WM_CM_S0` | 预期降级；换真实 X11 合成器验证 |
| 鼠标穿透失效（点不到下层） | 仍 active；`click_through=false`；窗口尚未 map 导致 hittest 重试耗尽 | 看 input shape 是否为 0；按 hotkey 切 passive；检查配置 |
| 被动时按键被吞 | 焦点恢复失败（X11 连接失败/WM 覆盖） | 看日志；确认 `x11rb` 连接；必要时手动点其他窗口 |
| 贴角位置偏了 | 多显示器/缩放/无 RandR | 看 `_NET_WORKAREA`、monitor 列表与 scale factor |
| 窗口拖不动 | WM 忽略 `_NET_WM_MOVERESIZE`（XWayland 常见） | 真实 X11 重测；当前无手动兜底 |
| 热键无反应 | 组合键被 WM 占用/注册失败 | 看启动日志；窗口会以 active 启动 |
| 位置没有保存 | 配置目录只读；保存失败 | 看“写入窗口状态失败”日志；设置 `XDG_CONFIG_HOME` 到可写目录 |

调试日志直接输出到 stderr；没有接入 tracing。常用命令：

```sh
DISPLAY=:0 xprop -root _NET_WORKAREA _NET_CURRENT_DESKTOP
DISPLAY=:0 xrandr --listmonitors
DISPLAY=:0 xwininfo -root -tree | grep 'inst@inst,linghe'
DISPLAY=:0 xwininfo -id <id> | grep -E 'Absolute|Width|Height|Depth'
```

## 11. 已知边界

- 仅 X11；Wayland 原生不支持。
- 无合成器时不透明且无圆角；`passive_opacity` 无效。
- 依赖 WM 的 EWMH 行为（置顶、拖动）。
- 没有任务栏 hint（`_NET_WM_STATE_SKIP_TASKBAR`），也没有手动拖动兜底；跨桌面已通过 `_NET_WM_DESKTOP` 实现。
- 多显示器不同 DPI 未适配。
- 焦点恢复是 best-effort，不保证成功。
- KDE Wayland 快捷键由 KGlobalAccel 管理，可在系统设置修改；其它 Wayland 仍走 X11，可能被合成器转发/抢占。
