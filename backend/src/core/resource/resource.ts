import { createHash, randomUUID } from "node:crypto"
import { createWriteStream, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import { dirname, join, posix } from "node:path"
import type { Readable } from "node:stream"
import { datetimeidpath } from "../util"

export type ResourceId = string

export type ResourceMeta = {
  id: ResourceId          // 相对 data/res 的路径，不含前导 "/"，未编码
  name: string            // 原始文件名
  size: number
  mime: string
  sha256?: string         // 有元数据记录时填写
  createdAt: string       // ISO 时间
  updatedAt?: string
}

export type ResourceData = { meta: ResourceMeta; data: Buffer }
export type CreateResult = { meta: ResourceMeta; deduplicated: boolean }
export type WriteOptions = { mime?: string; limitBytes?: number }
export type ResourceStoreOptions = {
  base64CacheTtlMs?: number
  cacheTtlMs?: number
}
export const RES_BASE64_CACHE_TTL = 60 * 60 * 1000
export type DayIndexFile = {
  version: 1
  day: string                     // YYYY-MM-DD，本地日期
  items: Record<string, ResourceId[]> // sha256 -> id 列表
}
export type ResResolver = (res: string, type: "image" | "file") => any

export class ResourcePathError extends Error {
  constructor(message = "Invalid resource path") {
    super(message)
    this.name = "ResourcePathError"
  }
}

export class ResourceTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Resource exceeds limit of ${limitBytes} bytes`)
    this.name = "ResourceTooLargeError"
  }
}

export function dayKey(date: Date): string {
  return date.getFullYear().toString().padStart(4, "0")
    + "-" + (date.getMonth() + 1).toString().padStart(2, "0")
    + "-" + date.getDate().toString().padStart(2, "0")
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code
}

function validateName(name: string): void {
  if (
    !name
    || name === "."
    || name === ".."
    || name.includes("/")
    || name.includes("\\")
    || name.includes("\0")
  ) {
    throw new ResourcePathError(`Invalid resource name: ${JSON.stringify(name)}`)
  }
}

function cloneIndex(index: DayIndexFile): DayIndexFile {
  const items: Record<string, ResourceId[]> = {}
  for (const [k, v] of Object.entries(index.items)) {
    items[k] = [...v]
  }
  return { version: 1, day: index.day, items }
}

function removeFromItems(items: Record<string, ResourceId[]>, sha: string, id: ResourceId): void {
  const list = items[sha]
  if (!list) return
  const filtered = list.filter(x => x !== id)
  if (filtered.length === 0) delete items[sha]
  else items[sha] = filtered
}

function uniqueName(name: string, n: number): string {
  if (n === 0) return name
  const ext = posix.extname(name)
  const stem = name.slice(0, name.length - ext.length)
  return `${stem}-${n}${ext}`
}

function makePrematureCloseError(): NodeJS.ErrnoException {
  const err = new Error("Premature close") as NodeJS.ErrnoException
  err.code = "ERR_STREAM_PREMATURE_CLOSE"
  return err
}

export class ResourceStore {
  readonly root: string       // <dataDir>/res
  readonly metaRoot: string   // <dataDir>/res-meta
  readonly indexRoot: string  // <dataDir>/res-index
  readonly tempRoot: string   // <dataDir>/res-tmp
  readonly base64CacheTtlMs: number
  private indexCache: { day: string; index: DayIndexFile } | null = null
  private indexQueue: Promise<void> = Promise.resolve()
  private base64Cache = new Map<ResourceId, { value: string; createdAt: number }>()

  constructor(dataDir: string, options: ResourceStoreOptions = {}) {
    this.root = join(dataDir, "res")
    this.metaRoot = join(dataDir, "res-meta")
    this.indexRoot = join(dataDir, "res-index")
    this.tempRoot = join(dataDir, "res-tmp")
    this.base64CacheTtlMs = options.base64CacheTtlMs ?? options.cacheTtlMs ?? RES_BASE64_CACHE_TTL

    mkdirSyncAll(this.root)
    mkdirSyncAll(this.metaRoot)
    mkdirSyncAll(this.indexRoot)
    mkdirSyncAll(this.tempRoot)
    clearDirSync(this.tempRoot)
  }

  resolver: ResResolver = (res, _type) => {
    return this.readBase64(res)
  }

  // 校验 id 并返回资源绝对路径；非法返回 null，不检查文件是否存在。
  resolve(id: ResourceId): string | null {
    if (typeof id !== "string" || id.length === 0) return null
    if (id.includes("\0") || id.includes("\\")) return null
    if (id.startsWith("/")) return null
    const parts = id.split("/")
    for (const part of parts) {
      if (part === "" || part === "." || part === "..") return null
    }
    const resolved = join(this.root, ...parts)
    if (resolved !== this.root && !resolved.startsWith(this.root + "/")) return null
    return resolved
  }

  private resolveOrThrow(id: ResourceId): string {
    const p = this.resolve(id)
    if (!p) throw new ResourcePathError(`Invalid resource id: ${JSON.stringify(id)}`)
    return p
  }

  private metaPath(id: ResourceId): string {
    return join(this.metaRoot, id + ".json")
  }

  private indexFilePath(day: string): string {
    return join(this.indexRoot, day + ".json")
  }

  private tempPath(): string {
    return join(this.tempRoot, randomUUID())
  }

  // 流式创建：分配 datetimeidpath(now)+name，当天去重，独占落盘。
  async create(name: string, source: Readable, options: WriteOptions = {}): Promise<CreateResult> {
    validateName(name)
    const mime = options.mime ?? "application/octet-stream"
    const spooled = await this.spool(source, options.limitBytes)
    try {
      const now = new Date()
      const today = dayKey(now)
      return await this.withDayIndex(async (initialIndex, indexToday) => {
        let current = initialIndex
        const sha = spooled.sha256
        const candidates = current.items[sha] ?? []
        const valid: ResourceId[] = []
        let hit: ResourceMeta | null = null

        for (const candidate of candidates) {
          let meta: ResourceMeta | null = null
          try {
            meta = await this.readMeta(candidate)
          } catch {
            meta = null
          }
          if (meta) {
            valid.push(candidate)
            if (!hit) hit = meta
          }
        }

        if (valid.length !== candidates.length) {
          const next = cloneIndex(current)
          if (valid.length > 0) next.items[sha] = valid
          else delete next.items[sha]
          await this.persistAndCommit(indexToday, next)
          current = next
        }

        if (hit) {
          return { meta: hit, deduplicated: true }
        }

        const id = await this.linkUnique(spooled.temp, datetimeidpath(now) + "/", name)
        const finalPath = join(this.root, id)
        const meta: ResourceMeta = {
          id,
          name,
          size: spooled.size,
          mime,
          sha256: sha,
          createdAt: now.toISOString(),
        }
        try {
          await this.writeMeta(id, meta)
        } catch (err) {
          await rm(finalPath, { force: true }).catch(() => {})
          throw err
        }

        const next = cloneIndex(current)
        next.items[sha] = [...(next.items[sha] ?? []), id]
        try {
          await this.persistAndCommit(indexToday, next)
        } catch (err) {
          await rm(finalPath, { force: true }).catch(() => {})
          await rm(this.metaPath(id), { force: true }).catch(() => {})
          throw err
        }

        return { meta, deduplicated: false }
      }, today)
    } finally {
      await rm(spooled.temp, { force: true }).catch(() => {})
    }
  }

  private async linkUnique(temp: string, dir: string, name: string): Promise<ResourceId> {
    const base = dir.endsWith("/") ? dir : dir + "/"
    const absDir = join(this.root, ...base.split("/").filter(Boolean))
    await mkdir(absDir, { recursive: true })
    for (let n = 0; n < 100000; n++) {
      const candidateName = uniqueName(name, n)
      const id = base + candidateName
      const abs = join(this.root, id)
      try {
        await link(temp, abs)
        return id
      } catch (err) {
        if (isErrno(err, "EEXIST")) continue
        throw err
      }
    }
    throw new Error("Unable to allocate a unique resource name")
  }

  async read(id: ResourceId): Promise<ResourceData | null> {
    const abs = this.resolveOrThrow(id)
    const meta = await this.readMeta(id)
    if (!meta) return null
    try {
      const data = await readFile(abs)
      return { meta, data }
    } catch (err) {
      if (isErrno(err, "ENOENT")) return null
      throw err
    }
  }

  // 同步读取并返回 data URL；默认缓存 60 分钟，可用构造函数选项或 ttlMs 覆盖。
  readBase64(id: ResourceId, ttlMs?: number): string | null {
    const abs = this.resolveOrThrow(id)
    const ttl = ttlMs ?? this.base64CacheTtlMs
    const now = Date.now()
    const cached = this.base64Cache.get(id)
    if (cached) {
      if (now - cached.createdAt < ttl) return cached.value
      this.base64Cache.delete(id)
    }

    let st
    try {
      st = statSync(abs)
    } catch (err) {
      if (isErrno(err, "ENOENT") || isErrno(err, "ENOTDIR")) return null
      throw err
    }
    if (!st.isFile()) return null

    let data: Buffer
    try {
      data = readFileSync(abs)
    } catch (err) {
      if (isErrno(err, "ENOENT")) return null
      throw err
    }

    let mime = "application/octet-stream"
    try {
      const raw = readFileSync(this.metaPath(id), "utf8")
      const parsed = JSON.parse(raw) as ResourceMeta
      if (parsed && typeof parsed === "object" && typeof parsed.mime === "string" && parsed.mime) {
        mime = parsed.mime
      }
    } catch {
      // keep default mime
    }

    const value = `data:${mime};base64,${data.toString("base64")}`
    this.base64Cache.set(id, { value, createdAt: now })
    return value
  }

  // 资源不存在 -> null；元数据缺失时由 stat 合成回退元数据。
  async readMeta(id: ResourceId): Promise<ResourceMeta | null> {
    const abs = this.resolveOrThrow(id)
    let st
    try {
      st = await stat(abs)
    } catch (err) {
      if (isErrno(err, "ENOENT") || isErrno(err, "ENOTDIR")) return null
      throw err
    }
    if (!st.isFile()) return null

    try {
      const raw = await readFile(this.metaPath(id), "utf8")
      const parsed = JSON.parse(raw) as ResourceMeta
      if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
        return parsed
      }
    } catch {
      // fall back to stat-derived metadata
    }

    return {
      id,
      name: id.slice(id.lastIndexOf("/") + 1),
      size: st.size,
      mime: "application/octet-stream",
      createdAt: st.mtime.toISOString(),
    }
  }

  // 流式覆盖内容，不参与去重；id 不变。资源不存在 -> null。
  async update(
    id: ResourceId,
    source: Readable,
    patch: { name?: string; mime?: string; limitBytes?: number } = {}
  ): Promise<ResourceMeta | null> {
    const finalPath = this.resolveOrThrow(id)
    if (patch.name !== undefined) validateName(patch.name)
    const existing = await this.readMeta(id)
    if (!existing) return null

    const spooled = await this.spool(source, patch.limitBytes)
    try {
      const now = new Date()
      return await this.withDayIndex(async (index, today) => {
        const currentMeta = await this.readMeta(id)
        if (!currentMeta) return null

        this.base64Cache.delete(id)
        await rename(spooled.temp, finalPath)
        const newMeta: ResourceMeta = {
          id,
          name: patch.name ?? currentMeta.name,
          size: spooled.size,
          mime: patch.mime ?? currentMeta.mime,
          sha256: spooled.sha256,
          createdAt: currentMeta.createdAt,
          updatedAt: now.toISOString(),
        }
        await this.writeMeta(id, newMeta)

        const createdToday = dayKey(new Date(newMeta.createdAt)) === today
        if (createdToday) {
          const next = cloneIndex(index)
          if (currentMeta.sha256) {
            removeFromItems(next.items, currentMeta.sha256, id)
          }
          removeFromItems(next.items, spooled.sha256, id)
          next.items[spooled.sha256] = [...(next.items[spooled.sha256] ?? []), id]
          await this.persistAndCommit(today, next)
        }
        return newMeta
      })
    } finally {
      await rm(spooled.temp, { force: true }).catch(() => {})
    }
  }

  // 删除正文与元数据，并从当天索引移除该 id；返回是否删除了资源文件。
  async remove(id: ResourceId): Promise<boolean> {
    const finalPath = this.resolveOrThrow(id)
    this.base64Cache.delete(id)
    return await this.withDayIndex(async (index, today) => {
      let removed = false
      try {
        await unlink(finalPath)
        removed = true
      } catch (err) {
        if (!isErrno(err, "ENOENT")) throw err
      }
      try {
        await unlink(this.metaPath(id))
      } catch (err) {
        if (!isErrno(err, "ENOENT")) throw err
      }

      const next = cloneIndex(index)
      let changed = false
      for (const list of Object.values(next.items)) {
        if (list.includes(id)) changed = true
      }
      if (changed) {
        for (const sha of Object.keys(next.items)) {
          removeFromItems(next.items, sha, id)
        }
        await this.persistAndCommit(today, next)
      }
      return removed
    })
  }

  // 递归列举并按 id 排序；prefix 按 id 前缀过滤，不返回孤儿元数据。
  async list(prefix?: string): Promise<ResourceMeta[]> {
    const ids: ResourceId[] = []
    const walk = async (absDir: string, relDir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(absDir, { withFileTypes: true })
      } catch (err) {
        if (isErrno(err, "ENOENT")) return
        throw err
      }
      for (const entry of entries) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          await walk(join(absDir, entry.name), rel)
        } else if (entry.isFile()) {
          if (prefix === undefined || rel.startsWith(prefix)) ids.push(rel)
        }
      }
    }
    await walk(this.root, "")
    ids.sort()
    const result: ResourceMeta[] = []
    for (const id of ids) {
      const meta = await this.readMeta(id)
      if (meta) result.push(meta)
    }
    return result
  }

  // 把来源流写入随机临时文件并计算大小与 sha256。
  private async spool(
    source: Readable,
    limitBytes?: number
  ): Promise<{ temp: string; size: number; sha256: string }> {
    const temp = this.tempPath()
    const hash = createHash("sha256")
    let size = 0

    try {
      const ws = createWriteStream(temp, { flags: "wx" })

      await new Promise<void>((resolve, reject) => {
        let settled = false
        let endCalled = false

        const cleanup = () => {
          source.off("data", onData)
          source.off("end", onEnd)
          source.off("error", onSourceError)
          source.off("close", onSourceClose)
          ws.off("drain", onDrain)
          ws.off("error", onWsError)
          ws.off("finish", onFinish)
        }

        const fail = (err: unknown, drainSource: boolean) => {
          if (settled) return
          settled = true
          cleanup()
          ws.destroy()
          // Keep an error listener on the source so late stream errors do not crash.
          source.on("error", () => {})
          if (drainSource) {
            source.resume()
          }
          reject(err)
        }

        const onFinish = () => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }

        const onDrain = () => {
          if (settled) return
          source.resume()
        }

        const onData = (chunk: Buffer | string) => {
          if (settled) return
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
          if (limitBytes !== undefined && size + buf.length > limitBytes) {
            fail(new ResourceTooLargeError(limitBytes), true)
            return
          }
          size += buf.length
          hash.update(buf)
          if (!ws.write(buf)) {
            source.pause()
            ws.once("drain", onDrain)
          }
        }

        const onEnd = () => {
          if (settled || endCalled) return
          endCalled = true
          ws.once("finish", onFinish)
          ws.end()
        }

        const onSourceError = (err: Error) => {
          fail(err, false)
        }

        const onSourceClose = () => {
          if (!settled && !source.readableEnded) {
            fail(makePrematureCloseError(), false)
          }
        }

        const onWsError = (err: Error) => {
          fail(err, false)
        }

        source.on("data", onData)
        source.on("end", onEnd)
        source.on("error", onSourceError)
        source.on("close", onSourceClose)
        ws.on("drain", onDrain)
        ws.on("error", onWsError)

        const sourceWithState = source as Readable & { errored?: Error | null }
        if (sourceWithState.errored) {
          fail(sourceWithState.errored, false)
        } else if (source.readableEnded) {
          onEnd()
        } else if (source.destroyed) {
          fail(makePrematureCloseError(), false)
        }
      })

      return { temp, size, sha256: hash.digest("hex") }
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {})
      throw err
    }
  }

  // 加载并串行执行当天索引的读取、检查与写回；fn 内不得再次进入该队列。
  private async withDayIndex<T>(
    fn: (index: DayIndexFile, today: string) => Promise<T>,
    todayOverride?: string
  ): Promise<T> {
    let release!: () => void
    const previous = this.indexQueue
    this.indexQueue = new Promise<void>(r => { release = r })
    await previous
    try {
      const today = todayOverride ?? dayKey(new Date())
      let cached = this.indexCache
      if (!cached || cached.day !== today) {
        const index = await this.loadIndex(today)
        cached = { day: today, index }
        this.indexCache = cached
      }
      return await fn(cached.index, today)
    } finally {
      release()
    }
  }

  private async loadIndex(day: string): Promise<DayIndexFile> {
    const path = this.indexFilePath(day)
    try {
      const raw = await readFile(path, "utf8")
      const parsed = JSON.parse(raw) as DayIndexFile
      if (!parsed || typeof parsed !== "object" || !parsed.items || typeof parsed.items !== "object") {
        return { version: 1, day, items: {} }
      }
      return { version: 1, day, items: parsed.items }
    } catch (err) {
      if (isErrno(err, "ENOENT")) return { version: 1, day, items: {} }
      throw err
    }
  }

  private async persistAndCommit(today: string, index: DayIndexFile): Promise<void> {
    await this.persistIndex(index)
    this.indexCache = { day: today, index }
  }

  // 临时文件 + rename 写入 data/res-index/<day>.json。
  private async persistIndex(index: DayIndexFile): Promise<void> {
    const temp = this.tempPath()
    const finalPath = this.indexFilePath(index.day)
    try {
      await writeFile(temp, JSON.stringify(index, null, 2), "utf8")
      await mkdir(this.indexRoot, { recursive: true })
      await rename(temp, finalPath)
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {})
      throw err
    }
  }

  private async writeMeta(id: ResourceId, meta: ResourceMeta): Promise<void> {
    const path = this.metaPath(id)
    const temp = this.tempPath()
    try {
      await writeFile(temp, JSON.stringify(meta, null, 2), "utf8")
      await mkdir(dirname(path), { recursive: true })
      await rename(temp, path)
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {})
      throw err
    }
  }
}


function mkdirSyncAll(path: string): void {
  mkdirSync(path, { recursive: true })
}

function clearDirSync(path: string): void {
  for (const entry of readdirSync(path)) {
    rmSync(join(path, entry), { recursive: true, force: true })
  }
}
