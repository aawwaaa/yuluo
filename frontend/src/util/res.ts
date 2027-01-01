export type ResUploadResult = {
  path: string
  meta: unknown
  deduplicated: boolean
}

/** 将资源 path 逐段编码为可请求的 /api/res URL（见 protocol/api/res.TLDR.md）。 */
export const resUrl = (path: string): string =>
  `/api/res/${path.split("/").map(encodeURIComponent).join("/")}`

/** 按协议上传单个资源；调用方提供原始 File，MIME 取自 file.type。 */
export async function uploadRes(file: File): Promise<ResUploadResult> {
  const headers: Record<string, string> = {}
  if (file.type) headers["Content-Type"] = file.type
  const response = await fetch(`/api/res-upload/${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers,
    body: file,
  })
  if (!response.ok) throw new Error(`upload failed (${response.status})`)
  return await response.json() as ResUploadResult
}
