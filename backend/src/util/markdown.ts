
export function loadMarkdown(md: string): {d: string, meta: any} {
  const meta: any = {}
  const lines = md.split("\n")
  let l
  while (l = lines.shift()) {
    if (l == "---") break
    const [n, ...d] = l.split(": ")
    meta[n] = JSON.parse(d.join(": "))
  }
  return {d: lines.join("\n"), meta}
}

export function saveMarkdown(d: string, meta: any) {
  const out = []
  for (const k in meta) {
    if (typeof(meta[k]) == "undefined") continue
    out.push(k + ": " + JSON.stringify(meta[k]))
  }
  out.push("---", d)
  return out.join("\n")
}
