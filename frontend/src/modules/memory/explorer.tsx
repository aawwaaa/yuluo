import { Fragment, useEffect, useRef, useState, type FC, type JSX } from "react"
import { useClientBus } from "../../client"
import type { Memory, MemoryBusData } from "./types"
import "./memory.css"

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, June: 5,
  July: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
}

/** 解析日期目录名 `YYMonDD`（如 26Nov22、26June7）为可排序时间戳。 */
function parseDateName(name: string): number | null {
  const m = /^(\d{2})(Jan|Feb|Mar|Apr|May|June|July|Aug|Sep|Oct|Nov|Dec)(\d{1,2})$/.exec(name)
  if (!m) return null
  const month = MONTHS[m[2]]
  if (month === undefined) return null
  return Date.UTC(2000 + Number(m[1]), month, Number(m[3]))
}

/** 文件夹在前；同一级按日期/名称倒序。 */
function compareNames(a: string, b: string): number {
  const aFile = a.endsWith(".md")
  const bFile = b.endsWith(".md")
  if (aFile !== bFile) return aFile ? 1 : -1

  const aDate = parseDateName(a)
  const bDate = parseDateName(b)
  if (aDate !== null && bDate !== null) return bDate - aDate

  return b.localeCompare(a)
}

function sortNames(names: string[]): string[] {
  // 删除记忆会把文件重命名为 *.md.bak；它们不是可读记忆，也不应被当成目录。
  return names.filter(name => !name.endsWith(".bak")).sort(compareNames)
}

function formatCreated(created: number): string {
  if (!created) return "unknown"
  return new Date(created).toLocaleString()
}

type Selection = {
  cp: string
  memory: Memory | null
  loading: boolean
}

const MemoryView: FC<{
  memory: Memory
  active: boolean
  current: boolean
}> = ({ memory, active, current }) => {
  return <article className="memory-view">
    <header className="memory-view-head">
      <code>{memory.checkpoint}</code>
      <span className="text-small text-muted">{formatCreated(memory.created)}</span>
      {current ? <span className="tag tag-primary">current</span> : null}
      {active ? <span className="tag tag-outline">active</span> : null}
    </header>

    <section>
      <h4 className="text-muted">Abstract</h4>
      <p>{memory.abstract || "—"}</p>
      {memory.emotion ? <p className="text-muted">* {memory.emotion}</p> : null}
    </section>

    <section>
      <h4 className="text-muted">Detail</h4>
      <p>{memory.detail || "—"}</p>
    </section>

    {memory.compact ? <section>
      <h4 className="text-muted">Compact</h4>
      <p>{memory.compact}</p>
    </section> : null}

    <footer className="text-small text-muted">
      <span>keep:</span>
      <code>{memory.keep || "—"}</code>
    </footer>
  </article>
}

export const MemoryExplorer: FC<{ path: string[] }> = ({ path }) => {
  const [bus, data] = useClientBus<MemoryBusData>(path, {
    actives: [],
    checkpoint: "",
  })

  const [entries, setEntries] = useState<Record<string, string[]>>({})
  const [expanded, setExpanded] = useState<string[]>([])
  const [selection, setSelection] = useState<Selection | null>(null)
  const [busy, setBusy] = useState<"memorize" | "compact" | null>(null)
  const [error, setError] = useState<string | null>(null)

  const requestSeq = useRef(0)

  /** 读取一个目录，并按日期倒序记录到树里。 */
  const loadDir = async (dir: string): Promise<string[]> => {
    if (!bus) return []
    const names = sortNames(await bus.invoke("list", dir) as string[])
    setEntries(prev => ({ ...prev, [dir]: names }))
    return names
  }

  useEffect(() => {
    if (!bus) return
    let cancelled = false
    bus.invoke("list", "").then((names: string[]) => {
      if (cancelled) return
      setEntries(prev => ({ ...prev, "": sortNames(names) }))
    }).catch((e: unknown) => {
      if (!cancelled) setError(String(e))
    })
    return () => {
      cancelled = true
    }
  }, [bus])

  /** 重新读取已展开过的目录（root 始终刷新）。 */
  const refreshTree = async () => {
    if (!bus) return
    const dirs = Array.from(new Set(["", ...Object.keys(entries)]))
    const next: Record<string, string[]> = {}
    await Promise.all(dirs.map(async dir => {
      next[dir] = sortNames(await bus.invoke("list", dir) as string[])
    }))
    setEntries(prev => ({ ...prev, ...next }))
  }

  const selectMemory = async (cp: string) => {
    if (!bus) return
    const seq = ++requestSeq.current
    setSelection({ cp, memory: null, loading: true })
    try {
      const memory = await bus.invoke("get", cp) as Memory | null
      if (seq !== requestSeq.current) return
      setSelection({ cp, memory, loading: false })
    } catch (e) {
      if (seq !== requestSeq.current) return
      setSelection({ cp, memory: null, loading: false })
      setError(String(e))
    }
  }

  const toggleDir = (dir: string) => {
    if (expanded.includes(dir)) {
      setExpanded(prev => prev.filter(d => d !== dir))
      return
    }
    setExpanded(prev => [...prev, dir])
    if (!(dir in entries))
      loadDir(dir).catch((e: unknown) => setError(String(e)))
  }

  const createMemorize = async () => {
    if (!bus || busy) return
    setBusy("memorize")
    setError(null)
    try {
      await bus.invoke("debug.memorize")
      await refreshTree()

      const checkpoint = (bus.data as MemoryBusData | null)?.checkpoint
      if (checkpoint) {
        const dir = checkpoint.split("/")[0]
        await loadDir(dir)
        setExpanded(prev => prev.includes(dir) ? prev : [...prev, dir])
        await selectMemory(checkpoint)
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(null)
    }
  }

  const createCompact = async () => {
    if (!bus || busy) return
    setBusy("compact")
    setError(null)
    try {
      await bus.invoke("debug.compact")
      await refreshTree()

      if (selection) {
        const seq = ++requestSeq.current
        const memory = await bus.invoke("get", selection.cp) as Memory | null
        if (seq === requestSeq.current)
          setSelection({ cp: selection.cp, memory, loading: false })
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(null)
    }
  }

  const renderEntries = (dir: string): JSX.Element[] => {
    const names = entries[dir]
    if (!names) return []

    return names.map(name => {
      const nodePath = dir ? `${dir}/${name}` : name

      if (name.endsWith(".md")) {
        const cp = nodePath.slice(0, -3)
        const active = data.actives.includes(cp)
        const current = data.checkpoint === cp
        const selected = selection?.cp === cp
        return <button
          key={nodePath}
          type="button"
          className={"btn btn-sm memory-tree-row " + (selected ? "btn-primary" : "btn-ghost")}
          title={cp}
          onClick={() => void selectMemory(cp)}
        >
          <span className="memory-tree-label">{name.slice(0, -3)}</span>
          <span className="memory-tree-badges">
            {current ? <span title="current checkpoint">●</span> : null}
            {active ? <span title="active memory">*</span> : null}
          </span>
        </button>
      }

      const open = expanded.includes(nodePath)
      return <Fragment key={nodePath}>
        <button
          type="button"
          className="btn btn-sm btn-ghost memory-tree-row"
          aria-expanded={open}
          onClick={() => toggleDir(nodePath)}
        >
          <span className="memory-tree-label">{open ? "▾" : "▸"} {name}</span>
        </button>
        {open ? <div className="memory-tree-children">{renderEntries(nodePath)}</div> : null}
      </Fragment>
    })
  }

  const active = selection ? data.actives.includes(selection.cp) : false
  const current = selection ? data.checkpoint === selection.cp : false

  return <div className="memory-explorer">
    <div className="memory-side">
      <div className="memory-tree">
        {entries[""] === undefined
          ? <span className="text-small text-muted">Loading...</span>
          : entries[""].length === 0
            ? <span className="text-small text-muted">No memories.</span>
            : renderEntries("")}
      </div>
      <div className="memory-actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!!busy || !bus}
          onClick={() => void createMemorize()}
        >
          {busy === "memorize" ? "creating..." : "createMemorize"}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!!busy || !bus}
          onClick={() => void createCompact()}
        >
          {busy === "compact" ? "compacting..." : "createCompact"}
        </button>
      </div>

      {error ? <div className="alert alert-danger memory-error">
        <span>{error}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setError(null)}>×</button>
      </div> : null}
    </div>

    <div className="memory-content">
      {!selection ? <div className="memory-hint text-muted">
        <span>Select a memory file.</span>
        <span className="text-small">Checkpoints are grouped by date (YYMonDD).</span>
      </div> : selection.loading ? <span className="text-muted">Loading...</span>
        : selection.memory ? <MemoryView memory={selection.memory} active={active} current={current} />
          : <span className="text-muted">Not found: {selection.cp}</span>}
    </div>
  </div>
}
