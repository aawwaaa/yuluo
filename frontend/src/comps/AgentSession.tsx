import type { ClientBusIAgent } from "protocol";
import React, { useEffect, useRef, useState, type FC } from "react";
import { useClientBus } from "../client";
import { AgentSessionMessage } from "./AgentSession_messages";
import { MultimodalInput } from "./MultimodalInput";

import "./AgentSession.css"

type AppendRole = "user" | "assistant" | "system"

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

  const [role, setRole] = useState<AppendRole>("user")

  return <div className={"agent-session state-" + state}>
    <div className="bar">
      <span className={"state state-" + state + " tag tag-" + (state == "idle"? "outline": "primary")}>{state}</span>
      {state != "idle"? <span className="loading"/>: null}
      <span className="path font-mono truncate">{path.join("/")}</span>
    </div>

    <section className="panel panel-session">
      <div className="code-header"><span className="code-language">session</span></div>
      <div className="session" ref={sessionRef}>
        {context?.map((a, i) => <AgentSessionMessage key={i} msg={a} />)}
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

    <MultimodalInput
      className="controls"
      placeholder="message to agent..."
      controls={<select value={role} onChange={e => setRole(e.target.value as AppendRole)} aria-label="message role">
        <option value="user">user</option>
        <option value="assistant">assistant</option>
        <option value="system">system</option>
      </select>}
      actions={<>
        <button className="btn btn-sm btn-secondary" type="button" onClick={() => bus?.invoke("debug.next")}>next</button>
        <button className="btn btn-sm btn-ghost" type="button" onClick={() => bus?.invoke("debug.resume")}>resume</button>
        <button className="btn btn-sm btn-danger" type="button" onClick={() => bus?.invoke("debug.reset")}>reset</button>
      </>}
      onSubmit={content => bus?.invoke("debug.appendMessage", role, content)}
    />
  </div>
}
