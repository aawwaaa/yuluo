import type { JSX } from "react/jsx-runtime";
import { AgentSession } from "./comps/AgentSession";
import { getWindowManager } from "./view";
import type { InstanceModuleClient } from "./core/module";
import { IMEmotion } from "./modules/emotion";
import { IMMemory } from "./modules/memory";

export const openRefRegistry: Record<string, (path: string[]) => JSX.Element> = {
  agent: (path) => <AgentSession path={path} />
}

export const instanceModules: Record<string, InstanceModuleClient> = {
  emotion: IMEmotion,
  memory: IMMemory
}

export function openRef(type: string, ref: string[]) {
  if (type in openRefRegistry)
    return getWindowManager()?.open({
      title: `${type}@${ref}`,
      children: openRefRegistry[type](ref)
    })
  return getWindowManager()?.open({
      title: `${type}@${ref}`,
      children: <div>Unknown type: {type}</div>
    })
}