export type MemoryBusData = {
  actives: string[]
  checkpoint: string
}

export type Memory = {
  checkpoint: string
  created: number
  abstract: string
  emotion: string
  detail: string
  keep: string
  compact: string
}

export type MemoryBusApi = {
  list(path: string): Promise<string[]>
  get(cp: string): Promise<Memory | null>
  "debug.memorize"(): Promise<void>
  "debug.compact"(): Promise<void>
}
