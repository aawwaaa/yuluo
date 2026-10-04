import { useEffect, useState, type FC, type JSX } from "react"
import { useClientBus } from "../client"
import { AgentSession } from "./AgentSession"

export const Instance: FC<{
  path: string[]
}> = ({path}) => {
  const [bus, {agent, state}] = useClientBus(path, {
    agent: null as null | string[],
    state: "idle" as "idle" | "run"
  })

  const [value, setValue] = useState("")
  const [showSession, setShowSession] = useState(false)

  const [conversations, setConversations] = useState<JSX.Element[]>([])

  useEffect(() => bus?.on("message", ({role, content}) => {
    setConversations(c => [...c, role == "info"
        ? <div className="line role-info">
            <span className="content">{content}</span>
          </div>
        : <div className={"line role-" + role}>
            <span className="role tag tag-outline">{role}</span>
            <span className="content">{content}</span>
          </div>])
  }), [bus, setConversations])
  
  return <div className="instance">
    <div className="conversation">
      {conversations}
    </div>
    <form onSubmit={e => {
      bus?.invoke("message", value)
      setValue("")
      e.preventDefault()
    }}>
      <span className={state == "idle"? "tag tag-outline": "tag tag-primary"}>{state == "idle"? "Idle": "Run"}</span>
      <input value={value} onChange={e => setValue(e.target.value)} type="text" placeholder="Type message here..." />
      <button type="submit">发送</button>
    </form>

    <input checked={showSession} onChange={e => setShowSession(e.target.checked)} type="checkbox" />

    {agent && showSession && <AgentSession path={agent} />}
  </div>
}