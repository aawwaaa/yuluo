import type { ClientBusIAgent } from "protocol";
import React, { useEffect, useRef, useState, type FC } from "react";
import { useClientBus } from "../client";

import "./AgentSession.css"

const agentMessage = (data: any) => data.role == "user" || data.role == "system"
  ? <>
      <div className="role tag tag-primary">{data.role}</div>
      <div className="content">{data.content}</div>
    </>
  : data.role == "tool"
  ? <>
      <div className="role tag tag-success">{data.role}</div>
      <div className="tool-call-id font-mono text-muted">{data.tool_call_id}</div>
      <code className="content">{data.content}</code>
    </>
  : <>
      <div className="role tag tag-warning">{data.role}</div>
      {data.reasoning_content? <div className="reasoning-content">{data.reasoning_content}</div>: null}
      <div className="content">{data.content}</div>
      {data.tool_calls && data.tool_calls.map((a: any, i: number) =>
        <div className="tool-call" key={i}>
          <div className="tool-call-id font-mono text-muted">{a.id}</div>
          <div className="tool-call-name font-mono code-function">{a.function.name}</div>
          <code className="tool-call-arguments">{a.function.arguments}</code>
        </div>
      )}
    </>

export const AgentSession: FC<{
  path: string[]
}> = ({path}) => {
  const [bus, {state, context, tokenCache}] = useClientBus<ClientBusIAgent>(path, {
    state: "idle",
    context: [],
    tokenCache: [],
    modules: {}
  })

  const [tokens, setTokens] = useState(tokenCache)

  useEffect(() => setTokens(tokenCache), [tokenCache])

  useEffect(() => bus?.on("token", (t) => {
    setTokens(tokens => [...tokens, t])
  }), [bus, setTokens])

  const sessionRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<HTMLElement>(null)

  // 滚动到底部，跟随最新内容
  useEffect(() => {
    if (sessionRef.current) sessionRef.current.scrollTop = sessionRef.current.scrollHeight
  }, [context])

  useEffect(() => {
    if (streamRef.current) streamRef.current.scrollTop = streamRef.current.scrollHeight
  }, [tokens])

  const [value, setValue] = useState("")

  const append = () => {
    if (!value.trim()) return
    bus?.invoke("debug.appendMessage", {role: "user", content: value})
    setValue("")
  }

  return <div className={"agent-session state-" + state}>
    <div className="bar">
      <span className={"state state-" + state + " tag tag-" + (state == "idle"? "outline": "primary")}>{state}</span>
      {state != "idle"? <span className="loading"/>: null}
      <span className="path font-mono truncate">{path.join("/")}</span>
    </div>

    <section className="panel panel-session">
      <div className="code-header"><span className="code-language">session</span></div>
      <div className="session" ref={sessionRef}>
        {context?.map((a, i) => <div className={"message type-" + a.data.role} key={i}>{agentMessage(a.data)}</div>)}
      </div>
    </section>

    <section className="panel panel-stream">
      <div className="code-header"><span className="code-language">stream</span></div>
      <code className="shadow" ref={streamRef}>
        {tokens?.map((a, i) => <React.Fragment key={i}>
          <span className={`type-${a.type}`}>{a.content}</span>
          {tokens?.[i+1]?.type != a.type? <br/>: null}
        </React.Fragment>)}
      </code>
    </section>

    <form className="controls" onSubmit={e => {
      e.preventDefault()
      append()
    }}>
      <input value={value} onChange={e => setValue(e.target.value)} type="text" placeholder="message to agent..." />
      <div className="btn-group">
        <button className="btn btn-sm btn-primary" type="submit">add</button>
        <button className="btn btn-sm btn-secondary" type="button" onClick={() => bus?.invoke("debug.next")}>next</button>
        <button className="btn btn-sm btn-ghost" type="button" onClick={() => bus?.invoke("debug.resume")}>resume</button>
        <button className="btn btn-sm btn-danger" type="button" onClick={() => bus?.invoke("debug.reset")}>reset</button>
      </div>
    </form>
  </div>
}