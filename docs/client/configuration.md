# 配置与窗口状态

实现：`src/config.rs`。本文列出当前真实生效的字段、默认值、校验与持久化行为。设计稿里的部分配置项（`hotkeys`、`notifications`、`ui.close_to_tray`、`[window-state.instance.*]`）**尚未实现**，不在本文表格中。

## 1. 文件位置

`client/src/config.rs::config_dir()` 的解析顺序：

1. `$XDG_CONFIG_HOME/yuluo-client/`（`XDG_CONFIG_HOME` 非空）
2. `$HOME/.config/yuluo-client/`
3. 当前工作目录下的 `.yuluo-client/`（最后兜底）

文件：

| 文件 | 作用 | 是否自动创建 |
| --- | --- | --- |
| `config.toml` | 连接与 pet 配置 | 否；缺失时用默认值 |
| `window-state.toml` | pet 贴角 offset | 保存时创建目录与文件 |

开发/测试时可以把 `XDG_CONFIG_HOME` 指到工作区，避免写入只读的 `~/.config`：

```sh
XDG_CONFIG_HOME="$PWD/client/target/config" cargo run --manifest-path client/Cargo.toml
```

## 2. `config.toml` 字段

所有字段带 serde default；缺失字段使用默认值。未知字段被忽略。

注意这是**容器级** `#[serde(default)]`：缺失字段从 `Config::default()` 取，而不是字段类型的默认值（否则 `message_auto_remove` 会变成 0）。新增字段必须写进 `Config::default()`。

### 顶层

| 字段 | 类型 | 默认值 | 当前行为 / 校验 |
| --- | --- | --- | --- |
| `message_auto_remove` | int（u64） | `60` | 每条消息 append 后多少秒自动移除；`0` = 不自动移除；clamp 0–86400；由 `src/windows/instance/expiry.rs` 消费，见 [instance-window.md §5.1](instance-window.md#51-消息自动移除) |

顶层键必须写在第一个 `[table]` 之前，否则 TOML 会把它解析进该表（客户端按未知字段忽略，实际退回默认 60）。改完需要重启进程。

### `[connection]`

| 字段 | 类型 | 默认值 | 当前行为 |
| --- | --- | --- | --- |
| `url` | string | `ws://127.0.0.1:5172/api/ws` | WebSocket URL；启动时读取一次 |
| `auto_reconnect` | bool | `true` | **已解析但未使用**；客户端始终自动重连 |

### `[pet]`

| 字段 | 类型 | 默认值 | 当前行为 / 校验 |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | 选择窗口壳：true = pet，false = normal（普通窗，480×640，始终 active） |
| `pinned_instance` | string | `"linghe"` | 实例名；实际 path 为 `["inst", name]`；不做字符校验 |
| `passive_opacity` | float | `0.55` | 只控制卡片背景 alpha；仅当 compositing=true 生效；clamp 0.2–1.0 |
| `auto_passive_secs` | int | `15` | 自动回被动秒数；0 = 关闭；类型为 u64，没有额外范围校验 |
| `width` | int | `380` | pet 逻辑宽度；clamp 240–1600；normal 忽略 |
| `height` | int | `560` | pet 逻辑高度；clamp 240–1600；normal 忽略 |
| `margin` | int | `16` | 没有窗口状态时的默认 offset；clamp 0–400 |
| `max_lines` | int | `500` | 会话模型最大行数；clamp 20–5000；超出从头部删除 |
| `click_through` | bool | `true` | true 时 passive 关闭鼠标命中；false 时窗口始终可点击（调试用） |
| `show_in_taskbar` | bool | `false` | **已解析但未使用**（任务栏 hint 未实现） |
| `monitor` | string | `"primary"` | `"primary"` 或纯数字索引（如 `"1"`）；经 RandR 选择显示器；无 RandR 时回退 workarea |

重要：

- 所有配置只在**启动时**读取；修改后需要重启进程。没有文件监听/热重载。
- `enabled = false` 时不会注册热键、不会贴角、不会自动回被动；窗口关闭会退出进程。
- `pinned_instance` 为空字符串时 path 为 `["inst", ""]`，仍会尝试连接；没有额外保护。
- `monitor` 不是数字也不是 `"primary"` 时按 primary 处理。
- `width/height` 也不会给 WM 设 min/max；pet 没有边框，正常不会被拖拽缩放；normal 固定 480×640 但 WM 仍可能允许缩放。

## 3. `window-state.toml`

结构：

```toml
[pet]
offset_x = 16
offset_y = 16
```

- 只有 pet 的右下角偏移；normal 窗口几何不保存。
- `offset_x/offset_y` 是距工作区右边缘/下边缘的距离，单位逻辑像素。
- 缺字段/文件缺失 → `None`，启动时使用 `pet.margin`。
- 文件损坏 → `WindowState::default()`，静默回退（不会打印）。
- 保存：
  - `Moved` 事件后 500ms 防抖；
  - 进程正常退出时再保存一次；
  - 先写 `window-state.toml.tmp`，再 rename；
  - 目录不存在会 `create_dir_all`；
  - 只读文件系统/权限失败只打印日志，不中断程序。
- 读取不做范围校验；负 offset 合法，下一次定位时会 clamp 到工作区。

### 保存时机细节

- 如果窗口管理器在启动定位后发出 `Moved`（常见），也会在 500ms 后写入一次当前 offset；正常退出时 `main` 一定会再 `save_now()` 一次。
- 拖动过程中多次 Moved 只重置防抖 Timer，最终保存一次。
- 没有在 close/passivate 时单独保存；如果进程被 `kill -9`，500ms 内的最后位置可能丢失。

## 4. 默认配置示例

```toml
# 每条消息 append 后多少秒自动移除；0 = 不自动移除
message_auto_remove = 60

[connection]
url = "ws://127.0.0.1:5172/api/ws"
auto_reconnect = true

[pet]
enabled = true
pinned_instance = "linghe"
passive_opacity = 0.55
auto_passive_secs = 15
width = 380
height = 560
margin = 16
max_lines = 500
click_through = true
show_in_taskbar = false
monitor = "primary"
```

想固定窗口位置时可以手写 `window-state.toml`：

```toml
[pet]
offset_x = 120
offset_y = 80
```

## 5. 环境变量

| 变量 | 作用 |
| --- | --- |
| `XDG_CONFIG_HOME` | 配置目录根；优先于 `$HOME/.config` |
| `HOME` | 没有 XDG 时的配置目录根 |
| `DISPLAY` | X11/XWayland 连接；本项目强制 X11，缺失会启动失败 |
| `YULUO_DEBUG_ACTIVE` | 仅 debug 构建：非空则以 active 启动（跳过首次 passive） |
| `SLINT_LIVE_PREVIEW` + `--features slint/live-preview` | Slint 实时预览，开发用，见 development.md |
| `RUST_BACKTRACE` | 标准 Rust 变量；panic 时打印回溯 |

没有实现 `YULUO_CONFIG` 之类的自定义路径变量。

## 6. 校验与失败行为

`Config::load()`：

- 文件不存在 → `Config::default()`。
- TOML 解析失败 → 打印“配置解析失败...”，使用默认配置（所有字段默认，不是部分合并）。
- 解析成功 → `validate()` clamp 上述范围。
- 没有写回：程序不会自动生成/修正 `config.toml`。

`WindowState::load()`：

- 文件不存在/解析失败 → 默认（None）。
- 没有日志。

`WindowState::save()`：

- 失败只 eprintln，不影响运行。

## 7. 新增 / 修改配置项

1. 在 `Config`（顶层）、`PetConfig` 或 `ConnectionConfig` 增加字段；结构体已有容器级 `#[serde(default)]`，缺字段时取对应 `Default`。
2. 更新对应 `Default` 实现；顶层字段要改手写的 `Config::default()`（`Config` 没有 `derive(Default)`）。
3. 如果需要范围校验，加到 `Config::validate()`。
4. 在 `InstanceView::new`/启动流程中读取并传给 Slint 属性或 Rust 状态。
5. 更新本文表格与 `docs/client/known-limitations.md`（如果只是解析未实现，要明确标注）。
6. 示例配置同步到 `client/README.md`。

当前没有配置迁移机制；增加字段是向后兼容的（旧文件缺字段用默认），重命名字段会静默丢失旧值。
