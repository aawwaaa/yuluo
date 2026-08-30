import React, { useEffect, useState, type FC } from "react";
import { useClientBus } from "../client";

import "./AgentSession.css"

const agentMessage = (data: any) => data.role == "user" || data.role == "system"
  ? <>
      <div className="role">{data.role}</div>
      <div className="content">{data.content}</div>
    </>
  : data.role == "tool"
  ? <>
      <div className="role">{data.role}</div>
      <div className="tool-call-id">{data.tool_call_id}</div>
      <code className="content">{data.content}</code>
    </>
  : <>
      <div className="role">{data.role}</div>
      {data.reasoning_content? <div className="reasoning-content">{data.reasoning_content}</div>: null}
      <div className="content">{data.content}</div>
      {data.tool_calls && data.tool_calls.map((a: any, i: number) =>
        <div className="tool-call" key={i}>
          <div className="tool-call-id">{a.id}</div>
          <div className="tool-call-name">{a.function.name}</div>
          <code className="tool-call-arguments">{a.function.arguments}</code>
        </div>
      )}
    </>

export const AgentSession: FC<{
  path: string[]
}> = ({path}) => {
  const [bus, {state, context, tokenCache}] = useClientBus(path, {
    state: "Unknown",
    context: [] as any[],
    tokenCache: [] as {type: "think" | "content" | "tool", content: string}[]
  })

  const [tokens, setTokens] = useState(tokenCache)

  useEffect(() => setTokens(tokenCache), [tokenCache])

  useEffect(() => bus?.on("token", (t) => {
    setTokens(tokens => [...tokens, t])
  }), [bus, setTokens])

  const [value, setValue] = useState("")

  return <div className="agent-session">
    <span className="state">{state}</span><br/>
    <div className="session">
      {context?.map((a, i) => <div className={"message type-" + a.data.role} key={i}>{agentMessage(a.data)}</div>)}
    </div>
    <code className="shadow">
      {tokens?.map((a, i) => <React.Fragment key={i}>
        <span className={`type-${a.type}`}>{a.content}</span>
        {tokens?.[i+1]?.type != a.type? <br/>: null}
      </React.Fragment>)}
    </code><br/>
    <input value={value} onChange={e => setValue(e.target.value)} type="text" />
    <button onClick={() => {
      bus?.invoke("debug.appendMessage", {role: "user", content: value})
      setValue("")
    }}>add</button>
    <button onClick={() => bus?.invoke("debug.next")}>next</button>
    <button onClick={() => bus?.invoke("debug.resume")}>resume</button>
  </div>
}