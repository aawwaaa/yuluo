import { useEffect, useRef, useState, type FC, type JSX, type Ref, type RefObject } from "react"
import { useClientBus } from "../client"

import "./Instance.css"
import { instanceModules, openRef } from "../reg"
import { getWindowManager } from "../view"
import type { InstanceModuleClientHandle } from "../core/module"
import { IMUnknown } from "../modules/unknown"

export type InstanceStatusData = {type: string, message: string, meta: any} | null

const Detail: FC<{
  path: string[],
  modules: RefObject<Map<string, InstanceModuleClientHandle>>
}> = ({path, modules}) => {
  const [_, {agent}] = useClientBus(path, {
    agent: null as null | string[],
    state: "idle" as "idle" | "run",
    modules: {} as Record<string, [string, string[]]>,
    statusData: {type: "unknown", message: "unknown"} as InstanceStatusData
  })

  return <div className="instance-detail">
    <a href="#" onClick={() => {openRef("agent", agent!); return false}}>Session</a>

    {[...modules.current.entries()].map(a => a[1].listElement())}
  </div>
}

export const Instance: FC<{
  path: string[]
}> = ({path}) => {
  const [bus, {state, statusData, modules}] = useClientBus(path, {
    agent: null as null | string[],
    state: "idle" as "idle" | "run",
    modules: {} as Record<string, [string, string[]]>,
    statusData: {type: "unknown", message: "unknown"} as InstanceStatusData
  })

  const [value, setValue] = useState("")
  const conversationsRef = useRef<HTMLDivElement>(null)

  const [conversations, setConversations] = useState<JSX.Element[]>([])

  const handlesRef = useRef(new Map());
  const refFactories = useRef(new Map());

  const getRef = (id: string) => {
    if (!refFactories.current.has(id)) {
      refFactories.current.set(id, (handle: Ref<InstanceModuleClientHandle>) => {
        if (handle) handlesRef.current.set(id, handle);
        else handlesRef.current.delete(id);
      });
    }
    return refFactories.current.get(id);
  };

  useEffect(() => bus?.on("message", ({role, content}) => {
    console.log("!!!", role, content)
    setConversations(c => [...c, role == "info"
        ? <div key={Math.random()} className="line role-info">
            <span className="content">{content}</span>
          </div>
        : <div key={Math.random()} className={"line role-" + role}>
            <span className="role tag tag-outline">{role}</span>
            <span className="content">{content}</span>
          </div>])
  }), [bus, setConversations])

  useEffect(() => {
    const list = conversationsRef.current
    if (!list) return
    const observer = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (list.scrollHeight - list.scrollTop - list.clientHeight < 50)
          list.scrollTop = list.scrollHeight;
      })
    })
    observer.observe(list.firstElementChild!, {});
    return () => observer.disconnect()
  }, [conversationsRef.current])
  
  return <div className="instance">
    <div className="conversation" ref={conversationsRef}>
      <div>
        {conversations}
      </div>
    </div>
    <div className="status">
      <span className={state == "idle"? "tag tag-outline": "tag tag-primary"}>{state == "idle"? "Idle": "Run"}</span>
      { statusData ? <div className="status-data">
        <span className="type">{statusData.type}</span>· 
        <span className="message">{statusData.message}</span>
      </div> : null }

      <a href="#" onClick={() => {getWindowManager()?.open({
        title: "inst@" + path + "@detail",
        children: <Detail path={path} modules={handlesRef} />
      }); return false}}>Detail</a>
    </div>
    <div>
      {Object.entries(modules).map(([id, [type, path]]) => {
        const T = (instanceModules[type] ?? IMUnknown)
        return <T key={id} id={id} path={path} ref={getRef(id)} />
      })}
    </div>
    <form onSubmit={e => {
      bus?.invoke("message", value)
      setValue("")
      e.preventDefault()
    }} className="input">
      <input value={value} onChange={e => setValue(e.target.value)} type="text" placeholder="Type message here..." />
      <button type="submit">发送</button>
    </form>
  </div>
}