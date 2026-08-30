import type { FC } from "react";
import { Instance } from "./comps/Instance";

export const App: FC<{}> = ({}) => {
  return <div id="app">
    <Instance path={["inst", "linghe"]} />
  </div>
}