# 项目约定

## 参考范围

- 前端改动以 `protocol/` 中的协议定义为唯一契约：数据结构、方法签名、事件等都以 `protocol/` 为准，不要沿用旧实现的假设。
- 做 `frontend/` 相关改动时，不要查看 `client/` 和 `backend/`，除非用户明确允许；跨端行为通过 `protocol/` 对齐。
- `protocol/` 是共享契约。协议变更（例如方法签名变化）后，要同步适配前端调用方。
- 调用 `ClientBus` 远程方法时，参数和返回类型必须严格匹配 `protocol/` 中的声明。

## 访问区域控制

- 除明确要求外，`frontend/`, `backend/`, `client/`只能操作一个，选择一个后不可再读取另外两方代码。仍可以参考`protocol/`。
- `client/` 可参考 `frontend/` 实现，但以 `client/` 的特有代码为准。