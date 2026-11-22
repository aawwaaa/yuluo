import { useImperativeHandle } from "react";
import type { InstanceModuleClient } from "../core/module";

export const IMUnknown: InstanceModuleClient = ({id, path, ref}) => {
  useImperativeHandle(ref, () => ({
    listElement: () => <div key={id}>
      Unknown module: {id}, {path}
    </div>
  }))

  return <div key={id}></div>
}