## 消息类型与渲染

- `ContextMessageObject.type` 按“基础 → 高级”排列。渲染时要从高级往低级查找**最后一个已注册/可识别的类型**，而不是机械取最后一个元素；未知的自定义类型不应覆盖可渲染类型。
- 按类型分发渲染应使用多态注册表，例如 `Record<type, renderer>`。不要使用 `switch`/`if` 链或分散的硬编码类型集合；新增类型时通过注册 renderer 扩展，保证可维护性。
- 消息类型解析与渲染逻辑应提取到独立模块（如 `AgentSession_messages.tsx`；包含 JSX 时使用 `.tsx`），不要全部堆在组件文件中。

## 样式见STYLING.md