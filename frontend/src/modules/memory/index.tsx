import type { ClientBusIMemory } from "protocol"
import { useImperativeHandle, type FC } from "react"
import type { InstanceModuleClient } from "../../core/module"
import { useClientBus } from "../../client"
import { openRef } from "../../reg"

/** detail 中显示的入口：点击后打开文件管理器式记忆窗口。 */
const ListElement: FC<{ id: string, path: string[] }> = ({ id, path }) => {
  const [_, data] = useClientBus<ClientBusIMemory>(path, {
    actives: [],
    checkpoint: "",
  })

  return <div className="module-memory">
    <code className="id">{id}</code>
    <span> Checkpoint: </span>
    <code className="checkpoint">{data.checkpoint || "-"}</code>
    <span> </span>
    <a href="#" onClick={e => {
      e.preventDefault()
      openRef("memory", path)
    }}>打开记忆</a>
  </div>
}

export const IMMemory: InstanceModuleClient = ({ id, path, ref }) => {
  useImperativeHandle(ref, () => ({
    listElement: () => <ListElement key={id} id={id} path={path}></ListElement>
  }))

  return <div key={id}></div>
}
