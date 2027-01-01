import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import http from "node:http"
import express from "express"
import { ServerApp } from "../../src/core/app"
import { datetimeidpath } from "../../src/core/util"
import {
  dayKey,
  ResourcePathError,
  ResourceStore,
  ResourceTooLargeError,
  type ResourceMeta,
} from "../../src/core/resource/resource"
import { resourceApi } from "../../src/core/resource/resource-api"

async function withStore(fn: (store: ResourceStore, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "resource-test-"))
  try {
    const store = new ResourceStore(dir)
    await fn(store, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function withServer(
  fn: (base: string, app: ServerApp, store: ResourceStore, dir: string) => Promise<void>,
  options?: { limitBytes?: number }
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "resource-http-"))
  let server: http.Server | undefined
  try {
    const app = new ServerApp({ dataDir: dir })
    const exp = express()
    exp.use("/api", resourceApi(app, options))
    server = await new Promise<http.Server>(resolve => {
      const s = exp.listen(0, "127.0.0.1", () => resolve(s))
    })
    const address = server.address()
    assert.ok(address && typeof address === "object")
    await fn(`http://127.0.0.1:${address.port}/api`, app, app.res, dir)
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}

async function waitFreshSecond(): Promise<void> {
  const now = Date.now()
  const wait = 1000 - (now % 1000)
  if (wait < 950) return
  await new Promise(r => setTimeout(r, wait))
}

async function resFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(join(dir, "res"), { recursive: true, withFileTypes: true })
    return entries.filter(e => e.isFile()).map(e => join(e.parentPath, e.name))
  } catch {
    return []
  }
}

async function metaFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(join(dir, "res-meta"), { recursive: true, withFileTypes: true })
    return entries.filter(e => e.isFile()).map(e => join(e.parentPath, e.name))
  } catch {
    return []
  }
}

async function tempFiles(dir: string): Promise<string[]> {
  try {
    return await readdir(join(dir, "res-tmp"))
  } catch {
    return []
  }
}

function streamOf(...chunks: (string | Buffer)[]): Readable {
  return Readable.from(chunks.map(c => typeof c === "string" ? Buffer.from(c) : c))
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")

test("create streams chunks and writes data/meta/index in expected layout", async () => {
  await withStore(async (store, dir) => {
    const content = Buffer.concat([Buffer.from("hello "), Buffer.from("世界")])
    const result = await store.create("a b.txt", Readable.from([
      content.subarray(0, 3),
      content.subarray(3, 8),
      content.subarray(8),
    ]), { mime: "text/plain" })

    assert.equal(result.deduplicated, false)
    const { meta } = result
    assert.ok(meta.id.startsWith(datetimeidpath().slice(0, 9)))
    assert.ok(meta.id.endsWith("/a b.txt"))
    assert.ok(!meta.id.startsWith("/"))
    assert.ok(!meta.id.startsWith("res/"))
    assert.equal(meta.name, "a b.txt")
    assert.equal(meta.size, content.length)
    assert.equal(meta.mime, "text/plain")
    assert.equal(meta.sha256, sha256(content))
    assert.ok(meta.createdAt)

    const fileBytes = await readFile(join(dir, "res", meta.id))
    assert.deepEqual(fileBytes, content)
    const diskMeta = JSON.parse(await readFile(join(dir, "res-meta", meta.id + ".json"), "utf8")) as ResourceMeta
    assert.deepEqual(diskMeta, meta)
    assert.deepEqual(await tempFiles(dir), [])

    const index = JSON.parse(await readFile(join(dir, "res-index", dayKey(new Date()) + ".json"), "utf8"))
    assert.equal(index.version, 1)
    assert.equal(index.day, dayKey(new Date()))
    assert.deepEqual(index.items[meta.sha256!], [meta.id])
  })
})

test("same-second name conflicts get -1 and -2 and preserve earlier bytes", async () => {
  await waitFreshSecond()
  await withStore(async (store, dir) => {
    const a = await store.create("x.png", streamOf("one"))
    const b = await store.create("x.png", streamOf("two"))
    const c = await store.create("x.png", streamOf("three"))
    assert.ok(a.meta.id.endsWith("/x.png"))
    assert.ok(b.meta.id.endsWith("/x-1.png"))
    assert.ok(c.meta.id.endsWith("/x-2.png"))
    assert.equal(await readFile(join(dir, "res", a.meta.id), "utf8"), "one")
    assert.equal(await readFile(join(dir, "res", b.meta.id), "utf8"), "two")
    assert.equal(await readFile(join(dir, "res", c.meta.id), "utf8"), "three")
  })
})

test("invalid names and ids are rejected", async () => {
  await withStore(async (store) => {
    for (const name of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
      await assert.rejects(() => store.create(name, streamOf("x")), ResourcePathError)
    }
    for (const id of ["../x", "/abs", "a\\b", "a//b", "a/./b", "", "a\0b"]) {
      assert.equal(store.resolve(id), null)
      await assert.rejects(() => store.read(id), ResourcePathError)
      await assert.rejects(() => store.readMeta(id), ResourcePathError)
      await assert.rejects(() => store.update(id, streamOf("x")), ResourcePathError)
      await assert.rejects(() => store.remove(id), ResourcePathError)
    }
  })
})

test("read, update, remove roundtrip; fallback metadata; list and zero bytes", async () => {
  await withStore(async (store, dir) => {
    const empty = await store.create("empty.bin", streamOf())
    assert.equal(empty.meta.size, 0)
    const readEmpty = await store.read(empty.meta.id)
    assert.equal(readEmpty?.data.length, 0)

    const created = await store.create("sub.txt", streamOf("v1"), { mime: "text/plain" })
    const originalCreatedAt = created.meta.createdAt
    const updated = await store.update(created.meta.id, streamOf("version two"), {
      name: "renamed.txt",
      mime: "text/plain",
    })
    assert.ok(updated)
    assert.equal(updated.id, created.meta.id)
    assert.equal(updated.name, "renamed.txt")
    assert.equal(updated.createdAt, originalCreatedAt)
    assert.equal(updated.size, "version two".length)
    assert.ok(updated.updatedAt)
    assert.equal(updated.sha256, sha256("version two"))
    assert.equal((await store.read(created.meta.id))?.data.toString(), "version two")

    await rm(join(dir, "res-meta", created.meta.id + ".json"))
    const fallback = await store.readMeta(created.meta.id)
    assert.ok(fallback)
    assert.equal(fallback.id, created.meta.id)
    assert.equal(fallback.name, "sub.txt")
    assert.equal(fallback.size, "version two".length)
    assert.equal(fallback.mime, "application/octet-stream")
    assert.equal(fallback.sha256, undefined)

    await mkdir(join(dir, "res-meta", "orphan"), { recursive: true })
    await writeFile(join(dir, "res-meta", "orphan", "ghost.json"), JSON.stringify({ id: "orphan/ghost" }))
    const listed = await store.list()
    assert.deepEqual(listed.map(m => m.id).sort(), [created.meta.id, empty.meta.id].sort())
    assert.deepEqual((await store.list(datetimeidpath() + "/")).map(m => m.id).sort(), [created.meta.id, empty.meta.id].sort())

    assert.equal(await store.update("missing/file.txt", streamOf("x")), null)
    assert.deepEqual(await tempFiles(dir), [])

    assert.equal(await store.remove(empty.meta.id), true)
    assert.equal(await store.remove(empty.meta.id), false)
    await assert.rejects(() => stat(join(dir, "res", empty.meta.id)))
    await assert.rejects(() => stat(join(dir, "res-meta", empty.meta.id + ".json")))
    assert.equal(await store.read(empty.meta.id), null)
  })
})

test("stream failure, limit exceed and cancellation leave no leftovers", async () => {
  await withStore(async (store, dir) => {
    const failing = new Readable({
      read() {
        this.push("partial")
        this.destroy(new Error("boom"))
      },
    })
    await assert.rejects(() => store.create("fail.txt", failing), /boom/)
    assert.deepEqual(await resFiles(dir), [])
    assert.deepEqual(await metaFiles(dir), [])
    assert.deepEqual(await tempFiles(dir), [])

    const tooLarge = streamOf("12345", "67890")
    await assert.rejects(
      () => store.create("big.txt", tooLarge, { limitBytes: 7 }),
      (err: unknown) => err instanceof ResourceTooLargeError && err.limitBytes === 7
    )
    assert.deepEqual(await resFiles(dir), [])
    assert.deepEqual(await metaFiles(dir), [])
    assert.deepEqual(await tempFiles(dir), [])
    await assert.rejects(() => readFile(join(dir, "res-index", dayKey(new Date()) + ".json")))

    const cancelled = new Readable({
      read() {
        this.push("some")
        this.destroy()
      },
    })
    await assert.rejects(() => store.create("cancel.txt", cancelled))
    assert.deepEqual(await resFiles(dir), [])
    assert.deepEqual(await metaFiles(dir), [])
    assert.deepEqual(await tempFiles(dir), [])
  })
})

test("same-day dedup ignores second name; stale today entry is skipped", async () => {
  await withStore(async (store, dir) => {
    const first = await store.create("first.txt", streamOf("same content"), { mime: "text/plain" })
    const second = await store.create("second.txt", streamOf("same content"), { mime: "text/plain" })
    assert.equal(second.deduplicated, true)
    assert.equal(second.meta.id, first.meta.id)
    assert.equal(second.meta.name, "first.txt")
    assert.equal((await resFiles(dir)).length, 1)
    assert.deepEqual(await tempFiles(dir), [])
  })

  await withStore(async (store, dir) => {
    const content = "stale content"
    const hash = sha256(content)
    const day = dayKey(new Date())
    await mkdir(join(dir, "res-index"), { recursive: true })
    await writeFile(join(dir, "res-index", day + ".json"), JSON.stringify({
      version: 1,
      day,
      items: { [hash]: ["gone/missing.txt"] },
    }))

    const result = await store.create("new.txt", streamOf(content))
    assert.equal(result.deduplicated, false)
    assert.ok(result.meta.id.endsWith("/new.txt"))
    const saved = JSON.parse(await readFile(join(dir, "res-index", day + ".json"), "utf8"))
    assert.deepEqual(saved.items[hash], [result.meta.id])
  })
})

test("yesterday index entries do not dedup today's upload", async () => {
  await withStore(async (store, dir) => {
    const content = "yesterday content"
    const hash = sha256(content)
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    const yday = dayKey(yesterday)
    const id = datetimeidpath(yesterday) + "/old.txt"
    await mkdir(join(dir, "res", id.split("/").slice(0, 2).join("/")), { recursive: true })
    await mkdir(join(dir, "res-meta", id.split("/").slice(0, 2).join("/")), { recursive: true })
    await writeFile(join(dir, "res", id), content)
    await writeFile(join(dir, "res-meta", id + ".json"), JSON.stringify({
      id,
      name: "old.txt",
      size: content.length,
      mime: "text/plain",
      sha256: hash,
      createdAt: yesterday.toISOString(),
    }))
    await mkdir(join(dir, "res-index"), { recursive: true })
    await writeFile(join(dir, "res-index", yday + ".json"), JSON.stringify({
      version: 1,
      day: yday,
      items: { [hash]: [id] },
    }))

    const result = await store.create("today.txt", streamOf(content))
    assert.equal(result.deduplicated, false)
    assert.notEqual(result.meta.id, id)
  })
})

test("concurrent creates dedup same content and avoid overwriting same names", async () => {
  await waitFreshSecond()
  await withStore(async (store, dir) => {
    const [a, b] = await Promise.all([
      store.create("a.txt", streamOf("concurrent same content")),
      store.create("b.txt", streamOf("concurrent same content")),
    ])
    assert.equal(a.meta.sha256, b.meta.sha256)
    assert.equal(Number(a.deduplicated) + Number(b.deduplicated), 1)
    assert.equal(a.meta.id, b.meta.id)
    assert.equal((await resFiles(dir)).length, 1)
  })

  await waitFreshSecond()
  await withStore(async (store, dir) => {
    const [a, b] = await Promise.all([
      store.create("same.txt", streamOf("content A")),
      store.create("same.txt", streamOf("content B")),
    ])
    assert.notEqual(a.meta.id, b.meta.id)
    const aBytes = await readFile(join(dir, "res", a.meta.id), "utf8")
    const bBytes = await readFile(join(dir, "res", b.meta.id), "utf8")
    assert.deepEqual(new Set([aBytes, bBytes]), new Set(["content A", "content B"]))
  })
})

test("update maintains today's index and remove clears it", async () => {
  await withStore(async (store, dir) => {
    const created = await store.create("doc.txt", streamOf("old body"))
    const oldHash = created.meta.sha256!
    await store.update(created.meta.id, streamOf("new body"))
    const indexAfterUpdate = JSON.parse(await readFile(join(dir, "res-index", dayKey(new Date()) + ".json"), "utf8"))
    assert.equal(indexAfterUpdate.items[oldHash], undefined)
    assert.deepEqual(indexAfterUpdate.items[sha256("new body")], [created.meta.id])

    const oldUpload = await store.create("old.txt", streamOf("old body"))
    assert.equal(oldUpload.deduplicated, false)
    const newUpload = await store.create("new.txt", streamOf("new body"))
    assert.equal(newUpload.deduplicated, true)
    assert.equal(newUpload.meta.id, created.meta.id)

    assert.equal(await store.remove(created.meta.id), true)
    const indexAfterRemove = JSON.parse(await readFile(join(dir, "res-index", dayKey(new Date()) + ".json"), "utf8"))
    const values: string[] = Object.values(indexAfterRemove.items).flatMap(v => Array.isArray(v) ? v as string[] : [])
    assert.ok(!values.includes(created.meta.id))
    const again = await store.create("again.txt", streamOf("new body"))
    assert.equal(again.deduplicated, false)
    assert.notEqual(again.meta.id, created.meta.id)
  })

  await withStore(async (store, dir) => {
    const id = "old/old.txt"
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    await mkdir(join(dir, "res", "old"), { recursive: true })
    await mkdir(join(dir, "res-meta", "old"), { recursive: true })
    await writeFile(join(dir, "res", id), "old")
    await writeFile(join(dir, "res-meta", id + ".json"), JSON.stringify({
      id,
      name: "old.txt",
      size: 3,
      mime: "text/plain",
      sha256: sha256("old"),
      createdAt: yesterday.toISOString(),
    }))
    const updated = await store.update(id, streamOf("updated yesterday resource"))
    assert.ok(updated)
    let indexRaw: string | null = null
    try {
      indexRaw = await readFile(join(dir, "res-index", dayKey(new Date()) + ".json"), "utf8")
    } catch {
      indexRaw = null
    }
    if (indexRaw) {
      const index = JSON.parse(indexRaw)
      const values: string[] = Object.values(index.items).flatMap(v => Array.isArray(v) ? v as string[] : [])
      assert.ok(!values.includes(id))
    }
  })
})

test("index persists across store restarts and leaves no temp files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "resource-restart-"))
  try {
    const store1 = new ResourceStore(dir)
    const created = await store1.create("restart.txt", streamOf("restart content"))
    const indexDirEntries = await readdir(join(dir, "res-index"))
    assert.ok(indexDirEntries.every(name => name.endsWith(".json")))
    assert.deepEqual(await tempFiles(dir), [])

    const store2 = new ResourceStore(dir)
    const again = await store2.create("another.txt", streamOf("restart content"))
    assert.equal(again.deduplicated, true)
    assert.equal(again.meta.id, created.meta.id)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("HTTP upload, fetch, headers, HEAD and Range", async () => {
  await withServer(async (base, app, store, _dir) => {
    const name = "hi there 中文.txt"
    const upload = await fetch(`${base}/res-upload/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "hello http",
    })
    assert.equal(upload.status, 201)
    const body = await upload.json() as any
    assert.equal(body.path, body.meta.id)
    assert.ok(!body.path.startsWith("/"))
    assert.ok(!body.path.startsWith("res/"))
    assert.equal(body.meta.name, name)
    assert.equal(body.meta.mime, "text/plain")
    assert.equal("url" in body, false)
    assert.equal(body.deduplicated, false)

    const encoded = body.path.split("/").map(encodeURIComponent).join("/")
    const get = await fetch(`${base}/res/${encoded}`)
    assert.equal(get.status, 200)
    assert.equal(await get.text(), "hello http")
    assert.equal(get.headers.get("content-type"), "text/plain")
    assert.equal(get.headers.get("x-content-type-options"), "nosniff")
    assert.ok(get.headers.get("content-disposition")?.startsWith("inline;"))
    assert.ok(get.headers.get("content-disposition")?.includes("filename*=UTF-8''"))

    const head = await fetch(`${base}/res/${encoded}`, { method: "HEAD" })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get("content-length"), String("hello http".length))

    const range = await fetch(`${base}/res/${encoded}`, { headers: { range: "bytes=0-4" } })
    assert.equal(range.status, 206)
    assert.equal(await range.text(), "hello")

    const dedup = await fetch(`${base}/res-upload/other.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello http",
    })
    assert.equal(dedup.status, 200)
    const dedupBody = await dedup.json() as any
    assert.equal(dedupBody.deduplicated, true)
    assert.equal(dedupBody.path, body.path)
    assert.equal(dedupBody.meta.name, name)

    const missing = await fetch(`${base}/res/no/such.txt`)
    assert.equal(missing.status, 404)
    assert.ok(typeof (await missing.json() as any).error === "string")

    const direct = await store.read(body.path)
    assert.equal(direct?.data.toString(), "hello http")
    assert.equal((await app.res.readMeta(body.path))?.name, name)
  })
})

function rawRequestStatus(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET" }, res => {
      res.resume()
      res.on("end", () => resolve(res.statusCode ?? 0))
    })
    req.on("error", reject)
    req.end()
  })
}

test("HTTP invalid paths return 400 and traversal is blocked", async () => {
  await withServer(async (base, _app, _store, dir) => {
    const port = Number(new URL(base).port)
    await mkdir(join(dir, "secret"), { recursive: true })
    await writeFile(join(dir, "secret", "x.txt"), "secret")
    const encodedUpload = await fetch(`${base}/res-upload/${encodeURIComponent("bad/name")}`, {
      method: "POST",
      body: "x",
    })
    assert.equal(encodedUpload.status, 400)
    assert.ok(typeof (await encodedUpload.json() as any).error === "string")

    assert.equal(await rawRequestStatus(port, "/api/res/%2e%2e/secret/x.txt"), 400)
    assert.equal(await rawRequestStatus(port, "/api/res/..%2Fsecret%2Fx.txt"), 400)
    assert.equal(await rawRequestStatus(port, "/api/res/a%5Cb"), 400)
    assert.equal(await rawRequestStatus(port, "/api/res/a//b"), 400)
  })
})

test("HTTP MIME classes choose inline or attachment", async () => {
  await withServer(async (base) => {
    const cases: [string, string, string][] = [
      ["a.png", "image/png", "inline"],
      ["a.pdf", "application/pdf", "inline"],
      ["a.txt", "text/plain", "inline"],
      ["a.svg", "image/svg+xml", "attachment"],
      ["a.html", "text/html", "attachment"],
      ["a.bin", "application/octet-stream", "attachment"],
    ]
    for (const [name, mime, disposition] of cases) {
      const res = await fetch(`${base}/res-upload/${name}`, {
        method: "POST",
        headers: { "content-type": mime },
        body: "content for " + name,
      })
      assert.equal(res.status, 201)
      const { path } = await res.json() as any
      const encoded = path.split("/").map(encodeURIComponent).join("/")
      const get = await fetch(`${base}/res/${encoded}`)
      assert.equal(get.headers.get("content-type"), mime)
      assert.ok(get.headers.get("content-disposition")?.startsWith(disposition + ";"), name)
    }
  })
})

test("HTTP limit returns 413 for declared and actual streams, chunked upload works", async () => {
  await withServer(async (base, _app, _store, dir) => {
    const declared = await fetch(`${base}/res-upload/big.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "0123456789",
    })
    assert.equal(declared.status, 413)
    assert.ok(typeof (await declared.json() as any).error === "string")

    const chunkedOk = await fetch(`${base}/res-upload/ok.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("1234"))
          controller.enqueue(new TextEncoder().encode("5678"))
          controller.close()
        },
      }) as any,
      duplex: "half",
    } as RequestInit)
    assert.equal(chunkedOk.status, 413)
    assert.deepEqual(await resFiles(dir), [])
    assert.deepEqual(await metaFiles(dir), [])
    assert.deepEqual(await tempFiles(dir), [])
    let indexExists = true
    try {
      await readFile(join(dir, "res-index", dayKey(new Date()) + ".json"))
    } catch {
      indexExists = false
    }
    assert.equal(indexExists, false)
  }, { limitBytes: 5 })

  await withServer(async (base) => {
    const chunked = await fetch(`${base}/res-upload/chunked.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello "))
          controller.enqueue(new TextEncoder().encode("chunked"))
          controller.close()
        },
      }) as any,
      duplex: "half",
    } as RequestInit)
    assert.equal(chunked.status, 201)
    const body = await chunked.json() as any
    assert.equal(body.meta.size, "hello chunked".length)
    assert.equal((await fetch(`${base}/res/${body.path.split("/").map(encodeURIComponent).join("/")}`)).status, 200)
  })
})

test("HTTP client abort mid-upload leaves no files, meta, index or temp", async () => {
  await withServer(async (base, _app, store, dir) => {
    const port = Number(new URL(base).port)
    await new Promise<void>(resolve => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: `/api/res-upload/aborted.bin`,
        method: "POST",
        headers: { "content-length": "1000000", "content-type": "application/octet-stream" },
      })
      req.on("error", () => resolve())
      req.write(Buffer.alloc(1024, 1))
      setTimeout(() => {
        req.destroy()
        resolve()
      }, 50)
    })
    for (let i = 0; i < 100; i++) {
      if ((await tempFiles(dir)).length === 0 && (await resFiles(dir)).length === 0) break
      await new Promise(r => setTimeout(r, 20))
    }
    assert.deepEqual(await resFiles(dir), [])
    assert.deepEqual(await metaFiles(dir), [])
    assert.deepEqual(await tempFiles(dir), [])
    assert.equal(await store.list().then(l => l.length), 0)
  })
})

test("readBase64 returns data URL synchronously and caches with configurable ttl", async () => {
  await withStore(async (store, dir) => {
    const created = await store.create("pic.png", streamOf("v1"), { mime: "image/png" })
    const v1Url = `data:image/png;base64,${Buffer.from("v1").toString("base64")}`
    assert.equal(store.readBase64(created.meta.id), v1Url)
    assert.equal(store.readBase64("missing/pic.png"), null)
    assert.throws(() => store.readBase64("../x"), ResourcePathError)

    const abs = join(dir, "res", created.meta.id)
    await writeFile(abs, "v2")
    assert.equal(store.readBase64(created.meta.id), v1Url)
    await new Promise(r => setTimeout(r, 20))
    assert.equal(
      store.readBase64(created.meta.id, 10),
      `data:image/png;base64,${Buffer.from("v2").toString("base64")}`
    )

    await store.update(created.meta.id, streamOf("v3"), { mime: "text/plain" })
    assert.equal(
      store.readBase64(created.meta.id),
      `data:text/plain;base64,${Buffer.from("v3").toString("base64")}`
    )
    await store.remove(created.meta.id)
    assert.equal(store.readBase64(created.meta.id), null)
  })

  const dir = await mkdtemp(join(tmpdir(), "resource-b64-ttl-"))
  try {
    const store = new ResourceStore(dir, { base64CacheTtlMs: 25 })
    const created = await store.create("ttl.txt", streamOf("first"), { mime: "text/plain" })
    const abs = join(dir, "res", created.meta.id)
    assert.ok(store.readBase64(created.meta.id)?.endsWith(Buffer.from("first").toString("base64")))
    await writeFile(abs, "second")
    assert.ok(store.readBase64(created.meta.id)?.endsWith(Buffer.from("first").toString("base64")))
    await new Promise(r => setTimeout(r, 40))
    assert.ok(store.readBase64(created.meta.id)?.endsWith(Buffer.from("second").toString("base64")))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
