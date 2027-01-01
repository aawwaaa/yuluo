import type { ContentObject } from "protocol";
import { useRef, useState, type DragEvent, type FC, type ReactNode } from "react";
import { uploadContentObject } from "../util/content";
import { ContentObjectView } from "./Content";

import "./MultimodalInput.css";

/**
 * 多模态输入框：文本 + 可拖入/上传的文件与图像。
 * 提交时把文本与附件合并成一个 ContentObject 交给调用方，然后清空自身状态。
 */
export const MultimodalInput: FC<{
  onSubmit: (content: ContentObject) => void | Promise<void>
  placeholder?: string
  submitLabel?: ReactNode
  /** 输入框与按钮组之间的额外控件（例如角色选择）。 */
  controls?: ReactNode
  /** 提交按钮之后的额外操作按钮。 */
  actions?: ReactNode
  className?: string
}> = ({ onSubmit, placeholder = "message...", submitLabel = "add", controls, actions, className }) => {
  const [value, setValue] = useState("")
  const [pending, setPending] = useState<ContentObject[]>([])
  const [uploading, setUploading] = useState(0)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)

  const submit = () => {
    if (uploading > 0) return
    const items: ContentObject[] = []
    if (value.trim()) items.push({ type: "text", content: value })
    items.push(...pending)
    if (items.length === 0) return
    const content: ContentObject = items.length === 1
      ? items[0]
      : { type: "array", content: items }
    void onSubmit(content)
    setValue("")
    setPending([])
  }

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return
    setUploadError(null)
    setUploading(count => count + files.length)
    const results = await Promise.allSettled(files.map(async file => {
      try {
        return await uploadContentObject(file)
      } finally {
        setUploading(count => count - 1)
      }
    }))
    const uploaded: ContentObject[] = []
    const errors: string[] = []
    results.forEach((result, i) => {
      if (result.status === "fulfilled") {
        uploaded.push(result.value)
      } else {
        const reason = result.reason
        errors.push(`${files[i]?.name ?? "file"}: ${reason instanceof Error ? reason.message : String(reason)}`)
      }
    })
    if (uploaded.length > 0) setPending(items => [...items, ...uploaded])
    if (errors.length > 0) setUploadError(errors.join("\uff1b"))
  }

  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files")

  const onDragEnter = (e: DragEvent<HTMLFormElement>) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth.current += 1
    setDragging(true)
  }

  const onDragOver = (e: DragEvent<HTMLFormElement>) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "copy"
  }

  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragging(false)
  }

  const onDrop = (e: DragEvent<HTMLFormElement>) => {
    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return
    e.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    void uploadFiles(files)
  }

  return <form
    className={"multimodal-input" + (className ? " " + className : "") + (dragging ? " dragging" : "")}
    onSubmit={e => {
      e.preventDefault()
      submit()
    }}
    onDragEnter={onDragEnter}
    onDragOver={onDragOver}
    onDragLeave={onDragLeave}
    onDrop={onDrop}
  >
    {dragging ? <div className="drop-hint">松开以添加文件或图像</div> : null}
    {pending.length > 0 || uploading > 0 ? <div className="attachments">
      {pending.map((content, i) => <div className="attachment" key={i}>
        <ContentObjectView content={content} />
        <button
          className="btn btn-sm btn-ghost"
          type="button"
          onClick={() => setPending(items => items.filter((_, index) => index !== i))}
        >remove</button>
      </div>)}
      {uploading > 0 ? <span className="text-small text-muted uploading">
        <span className="loading"/> uploading {uploading}...
      </span> : null}
    </div> : null}
    {uploadError ? <div className="alert alert-danger text-small" role="alert">{uploadError}</div> : null}
    <div className="multimodal-input-row">
      <input value={value} onChange={e => setValue(e.target.value)} type="text" placeholder={placeholder} />
      {controls}
      <div className="btn-group">
        <button
          className="btn btn-sm btn-primary"
          type="submit"
          disabled={uploading > 0 || (!value.trim() && pending.length === 0)}
        >{submitLabel}</button>
        {actions}
      </div>
    </div>
  </form>
}
