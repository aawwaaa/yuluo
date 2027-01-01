# 资源接口 TL;DR

## 上传

```http
POST /api/res-upload/<encodeURIComponent(name)>
Content-Type: <mime>

<原始二进制请求体>
```

- 请求体直接作为原始字节流上传；空请求体合法。
- `name` 是单个文件名，可含空格、中文、扩展名；不能是空、`.`、`..`，也不能含 `/`、`\`、NUL。
- 未提供 `Content-Type` 时 MIME 记为 `application/octet-stream`；不嗅探内容。
- 超限返回 `413`。

成功响应：

```json
{
  "path": "26Jan5/143502/a.png",
  "meta": {}, // 我们不关心meta的内容
  "deduplicated": false
}
```

`path` 就是资源 id（等于 `meta.id`）：不带前导 `/`、不带 `res/`、未 URL 编码。

## 获取

将 `path` **逐段**编码后拼成 URL：

```ts
const encoded = path.split("/").map(encodeURIComponent).join("/")
const res = await fetch(`/api/res/${encoded}`)
```

```http
GET /api/res/<encodedPath...>
HEAD /api/res/<encodedPath...>
```

- 成功返回 `200` 和资源字节；支持 `Range`（`206`）与 `HEAD`。
- 响应包含 `Content-Type`（资源 MIME）、`X-Content-Type-Options: nosniff`、`Content-Disposition`。
- 图片（SVG 除外）、音视频、PDF、纯文本为 `inline`，其余（含 SVG、HTML）为 `attachment`。

## 错误返回

| 状态码 | 含义 |
|---|---|
| `400` | 路径/文件名非法（绝对路径、`.`、`..`、`/`、`\`、NUL、空路径段等） |
| `404` | 资源不存在 |
| `413` | 上传超过大小上限 |
| `500` | 服务端错误，不返回堆栈 |
