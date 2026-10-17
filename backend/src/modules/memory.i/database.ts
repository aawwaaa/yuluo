import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { DataHandle } from "../../core/data"
import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers"

import type { Memory } from "./memory"

/** Tunable parameters of the ranking curve. */
export type MemoryDatabaseConfig = {
  timeUnit: number
  embeddingBase: number
  matchFactor: number
  emotionFactor: number
  enforceFactor1: number
  enforceFactor2: number
  multiplyFactor: number
  significance: number
  shift: number
  topK: number
}

const DEFAULT_CONFIG: MemoryDatabaseConfig = {
  // Time decay is measured in days.
  timeUnit: 86400 * 1000,

  // The boundary between "relevant" and "irrelevant" cosine on our corpus sits
  // right around 0.5, measured over the real memory markdown.
  embeddingBase: 0.5,

  // 1.md proposed 2. Measured on the real corpus, bge-small-zh-v1.5 yields
  // cos ~0.62-0.78 for relevant and ~0.33-0.44 for irrelevant, so k=2 only
  // separated the two by 1.86x and a fresh irrelevant memory scored 0.788,
  // already above significance. k=6 gives 6.53x and drops the irrelevant case
  // to 0.504, under the threshold.
  matchFactor: 6,

  // 1.md proposed 0.9. Embedding each emotion keyword separately and taking the
  // max similarity spreads the scores over 0.47-0.995 (vs 0.42-0.68 for whole
  // comma-joined strings), which is what makes a steeper slope worthwhile:
  // 2.81x separation instead of 1.35x.
  emotionFactor: 3,

  enforceFactor1: 0.08,
  enforceFactor2: 1.2,

  // 1.md proposed 0.4, which gave a 1.73 day half-life at enforce_count=0 --
  // un-enforced memories faded out within two or three days. 0.08 stretches that
  // to 8.66 days, and 19.65 days once a memory has been enforced ten times, so
  // being recalled feeds back into being easier to recall.
  multiplyFactor: 0.08,

  significance: 0.6,

  // How far `enforce` pulls `anchor` toward the present. At 0.8 a single
  // enforce nearly resets the age clock (a 100 day old memory jumps from a
  // weight of 0.0000 to 1.4918), leaving 20% of the old anchor as a buffer.
  shift: 0.8,

  topK: 10
}

const MODEL = "Xenova/bge-small-zh-v1.5"
// `DataType` is not exported from the package root, and its submodule path is
// not in the exports map, so the literal is spelled out here.
const DTYPE = "q8"
// bge-zh models are trained with cls pooling, not mean.
const POOLING = "cls" as const
// Normalized vectors, so a dot product is a cosine similarity.
const NORMALIZE = true

const DB_FILE = "_db.json"
const DB_VERSION = 1

const BATCH = 16

// bge tokenizers inject the query instruction for asymmetric retrieval, but
// measured against our own memory documents it lowered top-1 cosine without
// improving ranking, so queries are embedded bare like the documents.

env.allowLocalModels = true
env.allowRemoteModels = false
env.localModelPath = join(__dirname, "../../../cache/")

export type MemoryMeta = {
  created: number
  anchor: number
  enforce_count: number
}

type StoredRecord = {
  checkpoint: string
  summary: number[]
  emotions: number[][]
  meta: MemoryMeta
}

type DatabaseFile = {
  version: number
  model: string
  dim: number
  config: MemoryDatabaseConfig
  records: StoredRecord[]
}

type MemoryRecord = {
  checkpoint: string
  summary: Float32Array
  emotions: Float32Array[]
  meta: MemoryMeta
}

const MODEL_KEY = MODEL + "@" + DTYPE

function splitKeywords(text: string): string[] {
  return text.split(/[,，]/)
    .map(a => a.trim())
    .filter(a => a.length > 0)
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

/**
 * A local vector store over `memory.i` checkpoint documents, ranked by a
 * product of semantic match, emotional resonance and time decay.
 */
export class MemoryDatabase {
  private records: MemoryRecord[] = []
  private extractor: FeatureExtractionPipeline | null = null
  private loading: Promise<FeatureExtractionPipeline> | null = null
  private path: string

  /** Ranking parameters, restored by `load` and persisted by `config`/`save`. */
  configData: MemoryDatabaseConfig

  constructor(dir: DataHandle) {
    this.path = join(dir.basePath, DB_FILE)
    this.configData = { ...DEFAULT_CONFIG }
    this.load()
  }

  get size(): number {
    return this.records.length
  }

  /** Synchronous read. Anything unexpected on disk yields an empty database. */
  private load() {
    this.records = []
    if (!existsSync(this.path)) return
    let file: DatabaseFile
    try {
      file = JSON.parse(readFileSync(this.path).toString())
    } catch (e) {
      console.error("MemoryDatabase: failed to parse", this.path, e)
      return
    }
    if (!file || file.version !== DB_VERSION) return
    if (file.model !== MODEL_KEY) return
    this.configData = { ...DEFAULT_CONFIG, ...file.config }
    if (!Array.isArray(file.records)) return
    for (const r of file.records) {
      if (!r || typeof r.checkpoint != "string" || !Array.isArray(r.summary)) continue
      if (!r.meta) continue
      this.records.push({
        checkpoint: r.checkpoint,
        summary: new Float32Array(r.summary),
        emotions: (r.emotions ?? []).map(a => new Float32Array(a)),
        meta: r.meta
      })
    }
  }

  private save() {
    const file: DatabaseFile = {
      version: DB_VERSION,
      model: MODEL_KEY,
      dim: this.records[0]?.summary.length ?? 0,
      config: this.configData,
      records: this.records.map(r => ({
        checkpoint: r.checkpoint,
        summary: Array.from(r.summary),
        emotions: r.emotions.map(a => Array.from(a)),
        meta: r.meta
      }))
    }
    writeFileSync(this.path, JSON.stringify(file))
  }

  /** Merges `partial` into `configData` and persists it. */
  config(partial: Partial<MemoryDatabaseConfig>): void {
    Object.assign(this.configData, partial)
    this.save()
  }

  private async getExtractor(): Promise<FeatureExtractionPipeline> {
    if (this.extractor) return this.extractor
    if (!this.loading) {
      this.loading = pipeline("feature-extraction", MODEL, {
        dtype: DTYPE
      }).then(p => this.extractor = p).catch(e => {
        // Clear the cached rejection so a later call can retry the download or
        // load again, rather than replaying this failure forever.
        this.loading = null
        throw e
      })
    }
    return this.loading
  }

  private async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = []
    let i = 0
    while (i < texts.length) {
      const batch = texts.slice(i, i + BATCH)
      const extractor = await this.getExtractor()
      const res = await extractor(batch, {
        pooling: POOLING,
        normalize: NORMALIZE
      })
      const dim = (res.dims as number[])[(res.dims as number[]).length - 1]
      for (const row of res.tolist() as number[][]) {
        out.push(new Float32Array(row.slice(0, dim)))
      }
      i += BATCH
    }
    return out
  }

  async add(memory: Memory): Promise<void> {
    const summaryText = (memory.abstract + "\n" + memory.detail).trim()
    if (!summaryText) return

    const keywords = splitKeywords(memory.emotion)
    const [summary] = await this.embed([summaryText])
    const emotions = keywords.length > 0
      ? await this.embed(keywords)
      : []

    const now = Date.now()
    const record: MemoryRecord = {
      checkpoint: memory.checkpoint,
      summary,
      emotions,
      meta: {
        created: memory.created || now,
        anchor: now,
        enforce_count: 0
      }
    }

    // Re-adding a checkpoint resets it, which keeps memorize idempotent.
    this.records = this.records.filter(a => a.checkpoint != record.checkpoint)
    this.records.push(record)
    this.save()
  }

  remove(checkpoint: string) {
    const next = this.records.filter(a => a.checkpoint != checkpoint)
    if (next.length == this.records.length) return
    this.records = next
    this.save()
  }

  /**
   * Marks a memory as actually used, pulling its anchor toward `time` and
   * slowing future decay. Synchronous -- it never touches the vectors.
   */
  enforce(checkpoint: string, time: number) {
    const r = this.records.find(a => a.checkpoint == checkpoint)
    if (!r) return
    r.meta.anchor = r.meta.anchor + (time - r.meta.anchor) * this.configData.shift
    r.meta.enforce_count += 1
    this.save()
  }

  async query(query: string, emotion: string, time: number): Promise<[checkpoint: string, weight: number][]> {
    if (this.records.length == 0) return []

    const [queryVector] = await this.embed([query])

    // An empty emotion leaves the emotion term out of the product entirely.
    let emotionVectors: Float32Array[] = []
    const keywords = splitKeywords(emotion)
    if (keywords.length > 0) emotionVectors = await this.embed(keywords)

    const hits: [string, number][] = []
    for (const r of this.records) {
      const cos_query = dot(queryVector, r.summary)
      // `null` means neither side supplied an emotion, in which case the
      // emotion term is skipped entirely. Scoring it as cos=0 instead would
      // silently apply a 0.223 multiplier and suppress good matches.
      let cos_emotion: number | null = null
      if (emotionVectors.length > 0 && r.emotions.length > 0) {
        let best = -Infinity
        for (const ev of r.emotions) {
          for (const qv of emotionVectors) {
            const s = dot(qv, ev)
            if (s > best) best = s
          }
        }
        cos_emotion = best
      }
      const weight = this.curve(cos_query, cos_emotion, r.meta, time)
      if (weight > this.configData.significance) hits.push([r.checkpoint, weight])
    }

    hits.sort((a, b) => b[1] - a[1])
    return hits.slice(0, this.configData.topK)
  }

  protected curve(cos_query: number, cos_emotion: number | null, meta: MemoryMeta, time: number): number {
    const c = this.configData
    const match = Math.exp(c.matchFactor * (cos_query - c.embeddingBase))
    // Absent emotional context must not count as dissimilar, so the factor is
    // omitted rather than evaluated at zero similarity.
    const emotion = cos_emotion == null
      ? 1
      : Math.exp(c.emotionFactor * (cos_emotion - c.embeddingBase))
    const days = (time - meta.anchor) / c.timeUnit
    return match * emotion * Math.exp(-this.lambda(meta) * days)
  }

  protected lambda(meta: MemoryMeta): number {
    const c = this.configData
    return c.multiplyFactor
      / (c.enforceFactor1 * Math.pow(meta.enforce_count, c.enforceFactor2) + 1)
  }
}