实现IMMemory:

detail显示一个`打开记忆` a

open`memory`:
打开一个文件管理器式窗口，左侧文件树（按日期倒序，带.md的为文件，不带的为文件夹），右侧文件内容
文件树下方两个按钮createMemorize, createCompact

附:

ClientBus memory 接口说明
该接口来自 IMMemory（src/modules/memory.i/memory.ts），是实例级模块总线，客户端通过实例 bus 的 modules.memory 取得路径后 attach。
1. 路径
// 实例 bus 数据中：
// inst.modules = { memory: ["memory", ["inst", "<instanceId>", "memory"]] }
const path = ["inst", instanceId, "memory"]
模块 id 固定为 "memory"（见 src/inst/linghe.ts）。
2. 数据（ClientBus<D> 的 D）
type MemoryBusData = {
  actives: string[]   // 当前活跃记忆的 checkpoint 列表
  checkpoint: string  // 当前检查点，格式 "YYMonDD/HHmmss"，如 "26Nov22/143012"
}
推送时机：attach / sync 时全量推送；save() 后再次推送（setCheckpoint、add、delete、modify、config 等都会触发）。
3. 方法（bus.invoke(name, ...args)）
方法	参数	返回值	说明
list	path: string	Promise<string[]>	列出模块数据目录 <inst>/memory/<path> 下的条目，已过滤 _module.json 与 _database。传 "" 可得到日期目录（如 26Nov22），传日期目录可得到记忆文件名（带 .md）。
get	cp: string	Promise<Memory | null>	读取并解析一条记忆。cp 是不带 .md 的 checkpoint 路径，如 "26Nov22/143012"；不存在返回 null。
debug.memorize	无	Promise<void>	立即创建一次检查点（走 memorize job）。RPC 会等任务执行完才 resolve。
debug.compact	无	Promise<void>	触发一次记忆压缩；若已有进行中的 compact 会复用它。同样等任务完成。
未暴露给客户端：delete（代码中被注释）、modify、config。
4. 事件
该 bus 不 emit 任何事件。debug.memorize / debug.compact 的进度通过实例 bus 的 statusData 反映：
// 实例 bus 数据
statusData: { type: string; message: string; meta: any } | null
// memorize: { type: "checkpoint", message: "Creating checkpoint ...", meta: { type: "checkpoint", checkpoint } }
// compact:  { type: "compact", message: "Compacting...", meta: { type: "compact" } }
5. Memory 结构
type Memory = {
  checkpoint: string  // 如 "26Nov22/143012"
  created: number     // 毫秒时间戳（来自文件头 `created:`）
  abstract: string
  emotion: string
  detail: string
  keep: string        // 保留策略标记，如 "new" / 某个 checkpoint
  compact: string     // 压缩摘要
}
6. 前端可用类型
export type MemoryBusData = {
  actives: string[]
  checkpoint: string
}

export type Memory = {
  checkpoint: string
  created: number
  abstract: string
  emotion: string
  detail: string
  keep: string
  compact: string
}

export type MemoryBusApi = {
  list(path: string): Promise<string[]>
  get(cp: string): Promise<Memory | null>
  "debug.memorize"(): Promise<void>
  "debug.compact"(): Promise<void>
}
7. 使用示例
import { useClientBus } from "../client"

// 从实例数据里取路径
const path = inst.modules.memory[1]

const [bus, data] = useClientBus<MemoryBusData>(path, {
  actives: [],
  checkpoint: "",
})

// 列出所有日期目录
const dates = await bus!.invoke("list", "")

// 列出某天的记忆文件（返回带 .md）
const files = await bus!.invoke("list", dates[0])

// 读取一条记忆（去掉 .md）
const mem = await bus!.invoke("get", `${dates[0]}/${files[0].replace(/\.md$/, "")}`)

// 手动创建检查点 / 压缩（耗时 RPC）
await bus!.invoke("debug.memorize")
await bus!.invoke("debug.compact")