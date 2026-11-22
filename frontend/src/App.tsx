import type { FC } from "react";
import { Instance } from "./comps/Instance";

import "./App.css"
import { WindowManager } from "./view";

export const App: FC<{}> = ({}) => {
  return <div id="app">
    <WindowManager>
      <Instance path={["inst", "linghe"]} />
    </WindowManager>
  </div>
}