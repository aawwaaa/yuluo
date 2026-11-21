import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class DataHandle {
  constructor(public basePath: string) {

  }

  child(name: string) {
    const sub = join(this.basePath, name)
    mkdirSync(sub, {recursive: true})
    return new DataHandle(sub)
  }

  exists(name: string): boolean {
    const sub = join(this.basePath, name + ".json")
    return existsSync(sub)
  }
  existsRaw(name: string): boolean {
    const sub = join(this.basePath, name)
    return existsSync(sub)
  }

  list(name: string) {
    const sub = join(this.basePath, name)
    mkdirSync(sub, {recursive: true})
    return readdirSync(sub)
  }

  file<T extends Object>(name: string): DataFileHandle<T> {
    const sub = join(this.basePath, name + ".json")
    mkdirSync(dirname(sub), {recursive: true})

    return {
      load: (def: T) => {
        if (!existsSync(sub)) return def
        return Object.assign(def, JSON.parse(readFileSync(sub).toString()))
      },
      save: (data) => {
        writeFileSync(sub, JSON.stringify(data, void 0, 2))
      },
      delete: () => {
        renameSync(sub, sub + ".bak")
      },
    }
  }

  raw(name: string): DataFileHandle<string> {
    const sub = join(this.basePath, name)
    mkdirSync(dirname(sub), {recursive: true})
    return {
      load: (def: string) => {
        if (!existsSync(sub)) return def
        return readFileSync(sub).toString()
      },
      save: (data) => {
        writeFileSync(sub, data)
      },
      delete: () => {
        renameSync(sub, sub + ".bak")
      }
    }
  }
}

export type DataFileHandle<T> = {
  load(def: T): T,
  save(data: T): void,

  delete(): void
}