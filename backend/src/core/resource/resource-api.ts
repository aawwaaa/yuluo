import express, { type NextFunction, type Request, type Response, type Router } from "express"
import type { ServerApp } from "../app"
import {
  ResourcePathError,
  ResourceTooLargeError,
  type ResourceMeta,
} from "./resource"

export const RES_UPLOAD_LIMIT = 64 * 1024 * 1024

function mimeOf(header: string | undefined): string {
  if (!header) return "application/octet-stream"
  const mime = header.split(";")[0].trim()
  return mime || "application/octet-stream"
}

function isInlineMime(mime: string): boolean {
  const base = mime.split(";")[0].trim().toLowerCase()
  if (base === "image/svg+xml") return false
  if (base.startsWith("image/")) return true
  if (base.startsWith("audio/")) return true
  if (base.startsWith("video/")) return true
  if (base === "application/pdf") return true
  if (base === "text/plain") return true
  return false
}

function encodeRFC5987(value: string): string {
  return encodeURIComponent(value)
    .replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())
}

function contentDisposition(meta: ResourceMeta): string {
  const type = isInlineMime(meta.mime) ? "inline" : "attachment"
  return `${type}; filename*=UTF-8''${encodeRFC5987(meta.name)}`
}

function sendJsonError(res: Response, status: number, message: string): void {
  if (!res.headersSent) {
    res.status(status).json({ error: message })
  }
}

function isAbortError(err: unknown, req: Request): boolean {
  if (req.aborted || req.destroyed) return true
  if (typeof err === "object" && err !== null) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ECONNRESET" || code === "EPIPE") {
      return true
    }
  }
  return false
}

export function resourceApi(
  app: ServerApp,
  options?: { limitBytes?: number }
): Router {
  const router = express.Router()
  const limitBytes = options?.limitBytes ?? RES_UPLOAD_LIMIT

  router.get("/res/*path", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw = req.params.path
      const parts = Array.isArray(raw) ? raw : [raw]
      const id = parts.join("/")
      const absolute = app.res.resolve(id)
      if (!absolute) {
        sendJsonError(res, 400, "Invalid resource path")
        return
      }
      const meta = await app.res.readMeta(id)
      if (!meta) {
        sendJsonError(res, 404, "Resource not found")
        return
      }
      res.setHeader("X-Content-Type-Options", "nosniff")
      res.setHeader("Content-Type", meta.mime)
      res.setHeader("Content-Disposition", contentDisposition(meta))
      res.sendFile(absolute, (err) => {
        if (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT" && !res.headersSent) {
            sendJsonError(res, 404, "Resource not found")
            return
          }
          if (!res.headersSent) next(err)
        }
      })
    } catch (err) {
      if (err instanceof ResourcePathError) {
        sendJsonError(res, 400, err.message)
        return
      }
      next(err)
    }
  })

  router.post("/res-upload/:name", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const declaredHeader = req.headers["content-length"]
      if (declaredHeader !== undefined) {
        const declared = Number(declaredHeader)
        if (Number.isFinite(declared) && declared > limitBytes) {
          sendJsonError(res, 413, `Resource exceeds limit of ${limitBytes} bytes`)
          return
        }
      }

      const rawName = req.params.name
      const name = Array.isArray(rawName) ? rawName.join("/") : rawName
      const result = await app.res.create(name, req, {
        mime: mimeOf(req.headers["content-type"]),
        limitBytes,
      })
      res.status(result.deduplicated ? 200 : 201).json({
        path: result.meta.id,
        meta: result.meta,
        deduplicated: result.deduplicated,
      })
    } catch (err) {
      if (err instanceof ResourcePathError) {
        sendJsonError(res, 400, err.message)
        return
      }
      if (err instanceof ResourceTooLargeError) {
        sendJsonError(res, 413, err.message)
        return
      }
      if (isAbortError(err, req)) {
        return
      }
      next(err)
    }
  })

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err)
      return
    }
    const message = err instanceof Error ? err.message : "Internal Server Error"
    sendJsonError(res, 500, message)
  })

  return router
}
