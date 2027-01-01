import type { ContentObjectFile, ContentObjectImage } from "protocol";
import { uploadRes } from "./res";

const imageExtension = /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i

const isImageFile = (file: File): boolean =>
  file.type.startsWith("image/") || imageExtension.test(file.name)

/** 按 protocol/message.ts 的示例，用上传后的资源 path 构造 external 内容对象。 */
export const contentFromUpload = (file: File, path: string): ContentObjectImage | ContentObjectFile =>
  isImageFile(file)
    ? { type: "external", subtype: "image", icon: path, name: file.name, desc: null, tags: [], res: path, ref: null }
    : { type: "external", subtype: "file", icon: null, name: file.name, desc: null, tags: [], res: path, ref: null }

/** 上传本地文件并返回可直接放入 ContextMessageObject.content 的对象。 */
export async function uploadContentObject(file: File): Promise<ContentObjectImage | ContentObjectFile> {
  const res = await uploadRes(file)
  return contentFromUpload(file, res.path)
}
