import type { ContentObject, ContentObjectFile, ContentObjectImage } from "protocol";
import type { FC } from "react";

import "./Content.css"

/** 渲染 external 类型的图片/文件内容。 */
const ExternalContent: FC<{ content: ContentObjectImage | ContentObjectFile }> = ({ content }) => {
  return <div className={"content-external content-external-" + content.subtype}>
    {content.subtype === "image" && content.res
      ? <img className="content-external-image" src={content.res} alt={content.name} />
      : <span className="content-external-icon tag tag-outline">{content.subtype}</span>}
    <div className="content-external-meta">
      <span className="content-external-name">{content.name}</span>
      {content.desc ? <span className="content-external-desc text-muted">{content.desc}</span> : null}
      {content.tags.length > 0 ? <span className="content-external-tags">
        {content.tags.map(tag => <span key={tag} className="tag tag-outline">{tag}</span>)}
      </span> : null}
    </div>
    {content.res ? <code className="content-external-res text-muted">{content.res}</code> : null}
    {content.subtype === "file" ? <code className="content-external-ref text-muted">{content.ref}</code> : null}
  </div>
}

/** 递归渲染 ContentObject（text / empty / array / image / file）。 */
export const ContentObjectView: FC<{ content: ContentObject }> = ({ content }) => {
  switch (content.type) {
    case "text":
      return <span className="content-text">{content.content}</span>
    case "empty":
      return null
    case "array":
      return <div className="content-array">
        {content.content.map((item, i) => <ContentObjectView key={i} content={item} />)}
      </div>
    case "external":
      return <ExternalContent content={content} />
  }
}
