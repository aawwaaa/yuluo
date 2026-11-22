创建WindowManager, WindowFrame，作为若干窗口容器

支持以窗口化形式显示元素，支持:
  拖动标题栏移动位置
  缩放
  最大化，关闭
  动态修改标题
  定义标题栏自定义按钮
  自行关闭/替换
  获取，设置大小，位置，状态

# WindowFrame / WindowManager API 说明

## 1. 组件构成

| 组件 | 职责 |
| --- | --- |
| `WindowManager` | 窗口容器。负责层级（zIndex）管理、边界计算、全局拖拽/缩放协调、窗口实例注册。 |
| `WindowFrame` | 单个窗口。负责标题栏、按钮、内容区、拖拽与缩放交互。 |
| `useWindowFrame()` | 在 `WindowFrame` 子树内获取当前窗口句柄，实现"自行关闭/替换"。 |

> `WindowFrame` 也可脱离 `WindowManager` 单独使用，此时以最近的定位祖先或 `viewport` 作为边界，zIndex 由 `zIndex` prop 自行控制。

---

## 2. 类型定义

```tsx
export type WindowState = 'normal' | 'maximized' | 'minimized';

/** 坐标与尺寸：x/y 为窗口左上角相对「容器左上角」的偏移（px），非 CSS transform 值 */
export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 可拖拽/缩放的边与角 */
export type ResizeEdge =
  | 'n' | 's' | 'e' | 'w'
  | 'ne' | 'nw' | 'se' | 'sw';

export interface TitleBarButton {
  /** 唯一标识，重复会被忽略 */
  key: string;
  /** 无障碍标签 & 悬浮提示 */
  title?: string;
  icon?: React.ReactNode;
  align?: 'left' | 'right';        // 默认 'right'
  order?: number;                  // 同 align 内排序，越小越靠前；默认 0
  disabled?: boolean;
  hidden?: boolean;
  danger?: boolean;                // 危险样式（如关闭）
  /** 点击回调；返回 false 不阻止其它行为，仅作为语义约定 */
  onClick?: (ctx: WindowFrameContext) => void;
}

/** 传入回调的只读上下文快照 */
export interface WindowFrameContext {
  id: string;
  title: React.ReactNode;
  state: WindowState;
  rect: WindowRect;
  /** 命令式句柄，便于在回调中操作窗口 */
  frame: WindowFrameHandle;
}
```

---

## 3. `WindowFrame` Props

### 3.1 标识与内容

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 自动生成 | 窗口唯一标识。在 `WindowManager` 内必须唯一。 |
| `title` | `ReactNode` | `''` | 标题栏文本/节点。**受控**：变化即重渲染标题。 |
| `children` | `ReactNode \| (ctx) => ReactNode` | — | 窗口内容；传函数可拿到 `WindowFrameContext`。 |
| `className` / `style` | 同 div | — | 作用于窗口根节点。 |
| `bodyClassName` / `bodyStyle` | 同 div | — | 作用于内容区。 |

### 3.2 位置与尺寸

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `rect` | `Partial<WindowRect>` | — | 受控位置尺寸（可只给部分字段）。 |
| `defaultRect` | `Partial<WindowRect>` | 见下 | 非受控初始值，默认 `{ x: 40, y: 40, width: 480, height: 320 }`；未给 `x/y` 时按层叠偏移自动排布。 |
| `minWidth` / `minHeight` | `number` | `200` / `120` | 缩放与设置时的下限（px）。 |
| `maxWidth` / `maxHeight` | `number` | `Infinity` | 上限（px）。 |
| `onRectChange` | `(rect: WindowRect, ctx) => void` | — | 拖拽/缩放过程中**实时**触发。 |
| `onRectCommit` | `(rect: WindowRect, ctx) => void` | — | 拖拽/缩放**结束**时触发，适合持久化。 |

> 坐标系：`x/y` 相对 `WindowManager` 内容盒左上角；单独使用时相对 `boundary` 指定元素。**不使用 CSS `transform` 语义**，内部实现可用 transform 优化，但 API 始终是布局坐标。

### 3.3 状态

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `state` | `WindowState` | — | 受控状态。 |
| `defaultState` | `WindowState` | `'normal'` | 非受控初始状态。 |
| `onStateChange` | `(state, prev, ctx) => void` | — | 状态变化回调。 |
| `onFocus` / `onBlur` | `(ctx) => void` | — | 窗口获得/失去焦点（层级最前/不再最前）。 |
| `active` | `boolean` | 由 Manager 管理 | 是否处于激活态（用于标题栏高亮样式）。 |

> `maximized` 时保留进入前的 `rect`，还原时恢复；`minimized` 时窗口内容仍挂载（可通过 `unmountOnMinimize` 控制）。

### 3.4 交互能力开关

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `draggable` | `boolean` | `true` | 是否允许拖动标题栏移动。 |
| `dragHandleSelector` | `string` | — | 额外可拖拽区域选择器（如 `'.drag-zone'`）；`data-no-drag` 的元素始终不触发拖拽。 |
| `resizable` | `boolean` | `true` | 是否允许缩放。 |
| `resizeEdges` | `ResizeEdge[]` | 全部 | 允许的缩放边/角。 |
| `resizeHandleSize` | `number` | `6` | 缩放热区宽度（px）。 |
| `closable` | `boolean` | `true` | 是否显示内置关闭按钮。 |
| `maximizable` | `boolean` | `true` | 是否显示内置最大化按钮。 |
| `minimizable` | `boolean` | `false` | 是否显示内置最小化按钮。 |
| `showTitleBar` | `boolean` | `true` | 是否渲染标题栏（`false` 时无拖拽入口，除非配置 `dragHandleSelector`）。 |
| `unmountOnMinimize` | `boolean` | `false` | 最小化时卸载内容。 |
| `unmountOnClose` | `boolean` | `true` | 关闭后是否立即卸载 DOM（配合退出动画）。 |

### 3.5 标题栏自定义

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `titleBarButtons` | `TitleBarButton[]` | `[]` | **追加**到内置按钮两侧的自定义按钮。 |
| `titleBarLeft` | `ReactNode` | — | 标题左侧插槽（图标等）。 |
| `titleBarRight` | `ReactNode` | — | 内置按钮左侧插槽。 |
| `titleBarRender` | `(ctx, defaultNode) => ReactNode` | — | 完全自定义标题栏（需自行处理拖拽，或配合 `dragHandleSelector`）。 |

内置按钮可通过 `closable/maximizable/minimizable` 开关；自定义按钮用 `align` + `order` 定位。

### 3.6 生命周期与拦截

| Prop | 类型 | 说明 |
| --- | --- | --- |
| `onBeforeClose` | `() => boolean \| Promise<boolean>` | 返回 `false`（或 resolve `false`）阻止关闭；可用于"未保存"确认。 |
| `onClose` | `(ctx) => void` | 关闭按钮点击后（`onBeforeClose` 通过）触发。**不负责卸载**，由调用方通过 `WindowManager` 或自身状态移除。 |
| `onBeforeMaximize` / `onBeforeMinimize` | `() => boolean` | 同上，可拦截。 |
| `onMount` / `onUnmount` | `(ctx) => void` | 挂载/卸载时机。 |

### 3.7 其它

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `boundary` | `'parent' \| 'viewport' \| HTMLElement \| RefObject<HTMLElement>` | `'parent'` | 拖动/缩放的边界来源。 |
| `constrain` | `boolean` | `true` | 是否把窗口限制在 `boundary` 内（标题栏至少保持可见）。 |
| `zIndex` | `number` | 由 Manager 分配 | 独立使用时的层级。 |
| `transition` | `boolean` | `true` | 最大化/还原/最小化的过渡动画。 |
| `transitionDuration` | `number` | `180` | 动画时长（ms）。 |

---

## 4. `WindowFrameHandle`（命令式 API）

通过 `ref` 或 `useWindowFrame()` 获取：

```tsx
const frameRef = useRef<WindowFrameHandle>(null);
<WindowFrame ref={frameRef} ... />
```

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `close` | `() => Promise<boolean>` | 走完整关闭流程（含 `onBeforeClose`），返回是否成功关闭。 |
| `minimize` / `maximize` / `restore` | `() => void` | 直接切换状态（会走 `onBefore*` 拦截）。 |
| `setState` | `(s: WindowState) => void` | 同上，合并版。 |
| `toggleMaximize` | `() => void` | 在 `normal ⇄ maximized` 间切换。 |
| `getState` | `() => WindowState` | 当前状态。 |
| `setRect` | `(r: Partial<WindowRect>) => void` | 设置位置/尺寸，自动受 `min/max` 与 `boundary` 约束。 |
| `getRect` | `() => WindowRect` | 当前渲染坐标尺寸（`maximized` 时返回的是最大化后的矩形；原始矩形用 `getRestoreRect`）。 |
| `getRestoreRect` | `() => WindowRect` | 还原（非最大化）时的矩形。 |
| `setTitle` | `(t: ReactNode) => void` | **动态修改标题**（非受控用法；受控时请改 prop）。 |
| `getTitle` | `() => ReactNode` | 当前标题。 |
| `focus` | `() => void` | 置顶并获得焦点。 |
| `blur` | `() => void` | 主动失焦（不改变层级）。 |
| `setButtons` | `(buttons: TitleBarButton[]) => void` | 运行时替换自定义按钮集合。 |
| `setBody` | `(node: ReactNode) => void` | **替换内容区**（不需要重建窗口，保留位置/状态）。 |
| `replace` | `(patch: Partial<WindowFrameProps>) => void` | **整体替换窗口配置**（标题、内容、能力开关等），窗口实例 `id` 与交互状态保留。 |
| `getElement` | `() => HTMLElement \| null` | 根 DOM 节点，用于测量或第三方库挂载。 |
| `getBodyElement` | `() => HTMLElement \| null` | 内容区 DOM 节点。 |

### `useWindowFrame()`

```tsx
const win = useWindowFrame(); // WindowFrame 子树内使用，返回 WindowFrameHandle & WindowFrameContext
```

在内容组件中"自行关闭/替换"：

```tsx
function SaveAndClose() {
  const win = useWindowFrame();
  return (
    <button onClick={async () => {
      await save();
      await win.close();          // 自行关闭
    }}>保存并关闭</button>
  );
}
```

---

## 5. `WindowManager` Props & Handle

### Props

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `children` | `ReactNode` | — | 存放 `WindowFrame` 的容器（也支持命令式 `open` 动态创建）。 |
| `boundary` | 同 `WindowFrame.boundary` | `'viewport'` | 子窗口默认边界。 |
| `zIndexBase` | `number` | `1000` | 基础层级，激活窗口递增分配。 |
| `cascadeOffset` | `number` | `24` | 自动排布时的层叠偏移。 |
| `onWindowFocus` | `(id) => void` | — | 任意窗口激活时触发。 |
| `onWindowsChange` | `(windows: WindowInstance[]) => void` | — | 窗口集合变化（打开/关闭）。 |

### Handle（`ref`）

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `open` | `(cfg: WindowConfig) => string` | 命令式创建窗口，返回 `id`。 |
| `close` | `(id: string) => Promise<boolean>` | 关闭并卸载。 |
| `replace` | `(id: string, cfg: Partial<WindowConfig>) => void` | **替换**指定窗口的配置/内容，保留位置与状态。 |
| `update` | `(id: string, patch: Partial<WindowConfig>) => void` | 同上，语义更"局部更新"（与 `replace` 等价，`replace` 常用于内容整体替换）。 |
| `get` | `(id: string) => WindowFrameHandle \| undefined` | 取句柄，可调用第 4 节全部方法。 |
| `list` | `() => WindowInstance[]` | 当前窗口列表（含 `id/title/state/rect/zIndex`）。 |
| `focus` | `(id: string) => void` | 置顶。 |
| `closeAll` | `() => Promise<void>` | 依次走关闭流程。 |

---

## 6. 行为约定

1. **坐标与边界**：`x/y` 是相对边界的布局坐标；`constrain: true` 时拖动会把窗口限制在边界内，并保证标题栏始终可点（至少 `24px` 可见）。
2. **最大化**：最大化矩形 = 边界减去 `manager` 内边距，不触发 `onRectChange`；`onStateChange` 与 `onRectCommit`（最大化后的 rect）会触发。
3. **层级**：任意 `mousedown` / `focus` 会把窗口提升到 `zIndexBase + n`；`onFocus` 用于同步激活样式。
4. **受控优先级**：同一字段同时提供 `xxx` 与 `defaultXxx` 时以受控字段为准；受控字段变化会覆盖用户交互结果。
5. **性能**：拖动/缩放过程中只在动画帧内应用样式（不触发 React 重渲染），`onRectChange` 每帧节流触发；结束时 `onRectCommit` 一次。建议在 `onRectChange` 中只做轻量同步。
6. **键盘与无障碍**：标题栏 `role="dialog"` 容器，`Tab` 在窗口内循环；`Esc` 触发 `onBeforeClose`（可通过 `escToClose` 扩展）；缩放热区具备 `role="separator"` 与 `aria-orientation`。

---

## 7. 使用示例

```tsx
import { useRef } from 'react';
import { WindowManager, WindowFrame, useWindowFrame } from './window';

function Content() {
  const win = useWindowFrame();
  return (
    <div>
      <button onClick={() => win.setTitle('已重命名')}>改标题</button>
      <button onClick={() => win.setRect({ width: 800, height: 600 })}>放大</button>
      <button onClick={() => win.replace({ title: '新内容', children: <Other /> })}>替换</button>
      <button onClick={() => win.close()}>自行关闭</button>
    </div>
  );
}

export default function App() {
  const mgr = useRef<WindowManagerHandle>(null);

  return (
    <WindowManager ref={mgr} boundary="viewport" zIndexBase={1000}>
      <WindowFrame
        id="main"
        title="未命名文档"
        defaultRect={{ x: 80, y: 60, width: 640, height: 420 }}
        minWidth={320}
        minHeight={200}
        draggable
        resizable
        maximizable
        closable
        titleBarButtons={[
          { key: 'pin', title: '固定', icon: '📌', onClick: (ctx) => console.log(ctx.id) },
        ]}
        onBeforeClose={async () => window.confirm('确定关闭？')}
        onClose={() => mgr.current?.close('main')}
        onRectCommit={(r) => localStorage.setItem('rect', JSON.stringify(r))}
      >
        <Content />
      </WindowFrame>
    </WindowManager>
  );
}
```

---

## 8. 注意事项

- `onClose` 只做通知，**不自动卸载**；卸载由 `WindowManager.close(id)` 或调用方自身状态决定，避免受控/非受控两种用法冲突。
- `replace` 会保留窗口实例（`id`、`rect`、`state`、`zIndex`、焦点），只替换传入字段；若需彻底重建请 `close` + `open`。
- `unmountOnMinimize: false` 时被最小化的窗口内部副作用仍运行，长驻定时器请自行在可见性变化时暂停。
- 受控 `rect` 场景下，拖动过程中的内部临时值需在 `onRectChange` 中回写，否则松手会回弹。

# `getWindowManager` / 窗口动态创建与获取 API

用于在 **非 React 上下文**（事件回调、工具函数、异步任务）或 **跨窗口/跨组件** 场景下，拿到某个 `WindowManager` 实例，进而动态创建窗口、获取其它窗口句柄。

---

## 1. 模块级注册表

`WindowManager` 挂载时把自己注册进模块单例表，卸载时注销：

```ts
// 内部实现（示意）
const registry = new Map<string, WindowManagerHandle>();
let defaultId: string | null = null;
```

- `managerId` 由 `<WindowManager managerId="...">` 指定；不指定时自动生成 `wm_<n>`。
- `default` 为 `true` 的实例会成为「默认管理器」；若未显式指定，则最近挂载的实例为默认。
- 卸载时自动注销，**同 id 重新挂载会覆盖**（如 StrictMode 双调用，幂等）。

---

## 2. `getWindowManager`

```ts
export function getWindowManager(id?: string): WindowManagerHandle | undefined;
```

| 参数 | 说明 |
| --- | --- |
| `id` | 目标管理器 `managerId`。**省略**时返回「默认管理器」。 |

**语义**

| 场景 | 返回 |
| --- | --- |
| `id` 省略，存在默认管理器 | 默认管理器 handle |
| `id` 省略，无任何管理器 | `undefined` |
| `id` 指定且已挂载 | 对应 handle |
| `id` 指定但未挂载/已卸载 | `undefined` |

- **不会抛错**，返回 `undefined` 需调用方处理（SSR、首帧前、异步回调晚于卸载）。
- 返回的 handle 与 `ref` 拿到的是**同一个**对象，方法签名见前文 §5。
- handle 在管理器卸载后进入「失效态」：调用其方法为 no-op 并 `console.warn`；可用 `handle.isAlive()` 判断。

```tsx
// 任意位置（非组件内亦可）
const mgr = getWindowManager();
if (mgr?.isAlive()) {
  mgr.open({ title: '通知', children: <Toast />, defaultRect: { width: 320, height: 180 } });
}
```

---

## 3. `useWindowManager`

组件内使用，返回**非空** handle，找不到时抛错，避免到处 `?.`。

```ts
export function useWindowManager(id?: string): WindowManagerHandle;
```

```tsx
function Toolbar() {
  const mgr = useWindowManager();
  return <button onClick={() => mgr.open({ title: '新建窗口', children: <Editor /> })}>新建</button>;
}
```

> 需要「可空」语义时用 `getWindowManager()`；hook 版本适合断言「我一定在某个 Manager 内」。

---

## 4. 顶层便捷函数

基于 `getWindowManager()` 的薄封装，覆盖最常用操作：

```ts
/** 动态创建窗口，返回窗口 id；无管理器时返回 null 并 warn */
export function openWindow(cfg: WindowConfig, managerId?: string): string | null;

/** 获取任意窗口句柄（跨窗口、非 React 上下文均可） */
export function getWindow(windowId: string, managerId?: string): WindowFrameHandle | undefined;

/** 关闭指定窗口（走 onBeforeClose 流程），返回是否关闭成功 */
export function closeWindow(windowId: string, managerId?: string): Promise<boolean>;
```

**`WindowConfig`**（`open` / `openWindow` 入参）：

```ts
export interface WindowConfig extends Omit<WindowFrameProps, 'id' | 'ref'> {
  /** 省略则自动生成；重复会在同一 manager 内抛错 */
  id?: string;
}
```

`children` 可以是 `ReactNode`，也可以是 `(ctx: WindowFrameContext) => ReactNode`，与声明式用法一致。

```tsx
// 例如在 axios 拦截器里弹窗
import { openWindow } from './window';

http.interceptors.response.use(undefined, (err) => {
  openWindow({
    title: '请求失败',
    defaultRect: { width: 360, height: 200 },
    children: <ErrorPanel error={err} />,
    titleBarButtons: [{ key: 'retry', title: '重试', icon: '↻', onClick: () => retry(err) }],
  });
  return Promise.reject(err);
});
```

---

## 5. `useWindow(id)`：订阅式获取「其他窗口」

跨窗口操作时，被操作窗口可能尚未挂载或已卸载，直接 `getWindow` 拿到的可能是过时引用。`useWindow` 会订阅注册表变化：

```ts
export function useWindow(windowId: string, managerId?: string): WindowFrameHandle | undefined;
```

- 窗口挂载 → 触发重渲染返回 handle；卸载 → 回到 `undefined`。
- 适合「窗口 A 的按钮操作窗口 B」（如联动、同步标题）。

```tsx
function Controller() {
  const target = useWindow('editor');
  return (
    <button disabled={!target} onClick={() => target?.setRect({ width: 900, height: 640 })}>
      放大编辑器
    </button>
  );
}
```

---

## 6. `WindowManager` 新增 Props

| Prop | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `managerId` | `string` | 自动生成 | 注册表 key，供 `getWindowManager(id)` 定位。 |
| `default` | `boolean` | `false` | 标记为默认管理器（省略 `id` 时命中它）。多个为 `true` 时后者生效并 warn。 |

---

## 7. 行为与注意事项

1. **挂载时序**：注册发生在 `useLayoutEffect`，因此**首次 render 期间**的 `getWindowManager()` 可能拿不到本组件自身的实例；在 `useEffect`/事件回调中调用是安全的。子组件首帧 render 中调用需接受 `undefined`。
2. **SSR**：注册表是模块级状态，服务端渲染期间为空，`getWindowManager()` 返回 `undefined`。相关调用建议放在 `useEffect` 或事件中。
3. **StrictMode**：挂载 → 卸载 → 再挂载会走一轮注销/注册；handle 引用可能变化，请通过 `getWindowManager()` 重新获取而非长期缓存。
4. **多管理器**：一个页面存在多个 `WindowManager`（如分屏、弹层隔离）时，跨管理器 `open` 需显式传 `managerId`；窗口 id 的唯一边界是**单个 manager**，不同 manager 可重名。
5. **失效判断**：长期持有 handle（如缓存到单例）时，调用前用 `isAlive()` 或重新 `getWindow(id)` 获取，避免对已卸载窗口操作。
6. **关闭与卸载**：`closeWindow` 走 `onBeforeClose`，被拦截时返回 `false`；真正从 DOM 移除仍以 manager 的 `close` / 声明式卸载为准（见前文 §8）。

---

## 8. 完整示例

```tsx
import {
  WindowManager, WindowFrame,
  getWindowManager, useWindowManager, useWindow, openWindow, getWindow,
} from './window';

export default function App() {
  return (
    <WindowManager managerId="main" default zIndexBase={1000}>
      <WindowFrame id="editor" title="编辑器" defaultRect={{ x: 60, y: 60, width: 640, height: 420 }}>
        <EditorToolbar />
      </WindowFrame>

      <WindowFrame id="inspector" title="属性" defaultRect={{ x: 740, y: 60, width: 280, height: 420 }}>
        <Inspector />
      </WindowFrame>
    </WindowManager>
  );
}

// 组件内操作其它窗口
function EditorToolbar() {
  const self = useWindowManager();
  const inspector = useWindow('inspector');       // 订阅式获取别的窗口

  return (
    <div>
      <button onClick={() => inspector?.toggleMaximize()}>最大化属性面板</button>
      <button onClick={() => self.open({ title: '查找', children: <FindPanel /> })}>打开查找</button>
      <button onClick={() => getWindow('inspector')?.setTitle('属性（已修改）')}>改属性标题</button>
    </div>
  );
}

// 非 React 上下文
setTimeout(() => {
  openWindow({ title: '自动任务完成', children: <Done />, defaultRect: { width: 300, height: 140 } });
}, 3000);
```

---

## 9. 快捷参考

| 需求 | 调用 |
| --- | --- |
| 拿默认管理器 | `getWindowManager()` |
| 拿指定管理器 | `getWindowManager('main')` |
| 动态创建窗口 | `openWindow(cfg)` / `mgr.open(cfg)` |
| 拿任意窗口句柄 | `getWindow('editor')` / `mgr.get('editor')` |
| 组件内拿其它窗口并订阅变化 | `useWindow('editor')` |
| 组件内断言在 Manager 内 | `useWindowManager()` |
| 关闭其它窗口 | `await closeWindow('editor')` |