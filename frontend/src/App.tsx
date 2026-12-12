import type { ClientBusIAgentManager, ClientBusIInstanceManager } from "protocol";
import { useRef, type FC, type SubmitEvent } from "react";
import { Instance } from "./comps/Instance";

import "./App.css"
import { WindowManager } from "./view";
import { useClientBus } from "./client";
import { openRef } from "./reg";

export const App: FC<{}> = ({}) => {
  const [_1, {actives}] = useClientBus<ClientBusIAgentManager>(["agent"], {
    actives: []
  })
  const [_2, {instances}] = useClientBus<ClientBusIInstanceManager>(["inst"], {
    instances: []
  })

  const openInputRef = useRef<HTMLInputElement>(null)
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    const value = openInputRef.current?.value ?? ""
    const path = value.split(",")
    const type = {
      "agent": "agent",
      "inst": "inst"
    }[path[0]] ?? "???"
    openRef(type, path)
  }
  
  return <div id="app">
    <WindowManager>
      <div className="dashboard">
        <h3>Agents</h3>
        <h4>actives</h4>
        <ul>
          {actives.map(a => <li key={a}>
            <a onClick={() => openRef("agent", ["agent", a])}>{a}</a>
          </li>)}
        </ul>
        <h3>Inst</h3>
        <h4>instances</h4>
        <ul>
          {instances.map(([n, a]) => <li key={n}>
            <a onClick={() => openRef("inst", a)}>{n}</a>
          </li>)}
        </ul>
        <form onSubmit={submit}>
          <input placeholder="open" ref={openInputRef}></input>
        </form>
      </div>
      <Instance path={["inst", "linghe"]} />
    </WindowManager>
  </div>
}