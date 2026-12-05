import type { ClientBusI } from "../base.js"

export type Memory = {
  checkpoint: string,
  created: number,
  abstract: string,
  emotion: string,
  detail: string,
  keep: string,
  compact: string
}

export type MemoryModuleData = {
  actives: string[],
  checkpoint: string
}

export type MemoryModuleMethods = {
  "debug.memorize": () => Promise<void>,
  "debug.compact": () => Promise<void>,
  list: (path: string) => Promise<string[]>,
  get: (cp: string) => Promise<Memory | null>
}

export type ClientBusIMemory = ClientBusI<MemoryModuleData, {}, MemoryModuleMethods>
