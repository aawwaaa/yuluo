import type { FunctionComponent, Ref } from "react"
import type { JSX } from "react/jsx-runtime"

export type InstanceModuleClient = FunctionComponent<{id: string, path: string[], ref: Ref<InstanceModuleClientHandle>}>

export type InstanceModuleClientHandle = {
  listElement(): JSX.Element
}
