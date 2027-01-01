import type { ContextMessageObject, ContextMessageObjectToolCall } from "protocol";
import type { FC, ReactNode } from "react";
import { ContentObjectView } from "./Content";

const isToolCall = (msg: ContextMessageObject): msg is ContextMessageObjectToolCall => "tool" in msg

const reasoningOf = (msg: ContextMessageObject): string | null =>
  "reasoningContent" in msg && typeof msg.reasoningContent === "string" ? msg.reasoningContent : null

const sourceOf = (msg: ContextMessageObject): string | null =>
  "source" in msg && typeof msg.source === "string" ? msg.source : null

const metaOf = (msg: ContextMessageObject): unknown =>
  "meta" in msg ? msg.meta : undefined

const formatMeta = (meta: unknown): string => {
  if (typeof meta === "string") return meta
  try {
    return JSON.stringify(meta, null, 2) ?? String(meta)
  } catch {
    return String(meta)
  }
}

type MessageRenderer = (msg: ContextMessageObject, role: string) => ReactNode

const messageHeader = (msg: ContextMessageObject, role: string, tagClass: string) => <div className="message-header">
  <div className={"role tag " + tagClass}>{msg.rolename ?? role}</div>
  <div className="message-types font-mono text-muted">{msg.type.join(" / ")}</div>
</div>

const messageFooter = (msg: ContextMessageObject) => {
  const source = sourceOf(msg)
  const meta = metaOf(msg)
  return <>
    {source ? <div className="message-source text-small text-muted">
      source: <code>{source}</code>
    </div> : null}
    {meta !== undefined ? <details className="message-meta">
      <summary className="text-small text-muted">meta</summary>
      <code>{formatMeta(meta)}</code>
    </details> : null}
  </>
}

const contentBlock = (msg: ContextMessageObject) =>
  <div className="content"><ContentObjectView content={msg.content} /></div>

/** 用公共的外层结构生成某个类型的 renderer。 */
const defineRenderer = (
  tagClass: string,
  render: (msg: ContextMessageObject) => ReactNode,
): MessageRenderer => (msg, role) => <>
  {messageHeader(msg, role, tagClass)}
  {render(msg)}
  {messageFooter(msg)}
</>

const renderModel = (msg: ContextMessageObject) => {
  const reasoning = reasoningOf(msg)
  return <>
    {reasoning ? <div className="reasoning-content">{reasoning}</div> : null}
    {contentBlock(msg)}
  </>
}

const renderToolCall = (msg: ContextMessageObject) => <>
  {isToolCall(msg) ? <div className="tool-call" data-state={msg.state}>
    <div className="tool-call-id font-mono text-muted">{msg.id}</div>
    <div className="tool-call-name font-mono code-function">{msg.tool.name}</div>
    <span className="tool-call-state tag tag-outline">{msg.state}</span>
    <code className="tool-call-arguments">{msg.tool.args}</code>
  </div> : null}
  {contentBlock(msg)}
</>

const plainRenderer = defineRenderer("tag-outline", contentBlock)
const userRenderer = defineRenderer("tag-primary", contentBlock)
const modelRenderer = defineRenderer("tag-warning", renderModel)
const toolRenderer = defineRenderer("tag-success", renderToolCall)

/**
 * 消息类型 -> 渲染器。协议约定 type 从基础到高级排列，
 * 渲染时从高级往低级找最后一个已注册的类型。
 */
const messageRenderers: Record<string, MessageRenderer> = {
  message: plainRenderer,
  meta: plainRenderer,
  input: plainRenderer,
  instruct: plainRenderer,
  module: plainRenderer,
  trigger: plainRenderer,
  reminder: plainRenderer,
  data: plainRenderer,
  user: userRenderer,
  output: modelRenderer,
  model: modelRenderer,
  tool: toolRenderer,
}

/** 从 type 链中找出用于渲染的最合适（最高级且已注册）的消息类型。 */
export const messageTypeOf = (msg: ContextMessageObject) => {
  for (let i = msg.type.length - 1; i >= 0; i--) {
    const type = msg.type[i]
    if (Object.hasOwn(messageRenderers, type)) return type
  }
  return "message"
}

/** 按消息类型选择对应的 renderer 渲染一条会话消息。 */
export const AgentSessionMessage: FC<{ msg: ContextMessageObject }> = ({ msg }) => {
  const role = messageTypeOf(msg)
  const renderer = messageRenderers[role] ?? messageRenderers.message
  return <div className={"message type-" + role}>{renderer(msg, role)}</div>
}

