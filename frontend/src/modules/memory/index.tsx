import { useImperativeHandle, type FC } from "react"
import type { InstanceModuleClient } from "../../core/module"
import { useClientBus } from "../../client"
import { getWindowManager } from "../../view"
import { MemoryExplorer } from "./explorer"
import type { MemoryBusData } from "./types"

const windowKey = (path: string[]) => "memory:" + path.join("/")

/** detail 中显示的入口：点击后打开文件管理器式记忆窗口。 */
const ListElement: FC<{ id: string, path: string[] }> = ({ id, path }) => {
  const [_, data] = useClientBus<MemoryBusData>(path, {
    actives: [],
    checkpoint: "",
  })

  const open = () => {
    const manager = getWindowManager()
    if (!manager) return

    const key = windowKey(path)
    const opened = manager.get(key)
    if (opened) {
      opened.focus()
      return
    }

    try {
      manager.open({
        id: key,
        title: "memory@" + (path.slice(1, -1).join("/") || id),
        children: <MemoryExplorer path={path} />,
        defaultRect: { x: 120, y: 80, width: 760, height: 500 },
        minWidth: 420,
        minHeight: 240,
      })
    } catch (e) {
      // 连续点击时窗口可能还在挂载，open 会因 id 已保留而抛错；聚焦已有窗口即可。
      manager.get(key)?.focus()
      console.warn("[memory] open failed:", e)
    }
  }

  return <div className="module-memory">
    <code className="id">{id}</code>
    <span> Checkpoint: </span>
    <code className="checkpoint">{data.checkpoint || "-"}</code>
    <span> </span>
    <a href="#" onClick={e => {
      e.preventDefault()
      open()
    }}>打开记忆</a>
  </div>
}

export const IMMemory: InstanceModuleClient = ({ id, path, ref }) => {
  useImperativeHandle(ref, () => ({
    listElement: () => <ListElement key={id} id={id} path={path}></ListElement>
  }))

  return <div key={id}></div>
}
