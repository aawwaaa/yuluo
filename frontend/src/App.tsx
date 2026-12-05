import type { ClientBusIAgentManager, ClientBusIInstanceManager } from "protocol";
import type { FC } from "react";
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
      </div>
      <Instance path={["inst", "linghe"]} />
    </WindowManager>
  </div>
}