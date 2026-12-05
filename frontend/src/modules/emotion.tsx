import type { ClientBusIEmotion } from "protocol"
import { useImperativeHandle, type FC } from "react"
import type { InstanceModuleClient } from "../core/module"
import { useClientBus } from "../client"

const ListElement: FC<{id: string, path: string[]}> = ({id, path}) => {
  const [_, {current}] = useClientBus<ClientBusIEmotion>(path, {
    current: ""
  })

  return <div className="module-emotion">
    <code className="id">{id}</code>
    <span>Current: </span>
    <code className="current">{current}</code>
  </div>
}

export const IMEmotion: InstanceModuleClient = ({id, path, ref}) => {
  useImperativeHandle(ref, () => ({
    listElement: () => <ListElement key={id} id={id} path={path}></ListElement>
  }))

  return <div key={id}></div>
}