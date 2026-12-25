import { bodies, hasPlaceholder } from './placeholder.ts'

type Project = (text: string) => string

/** Snapshot only the values restored by this call. DSH normalizes diff inputs to LF. */
export function fileProjector(restored: ReadonlyMap<string, string>): Project {
  const forms = new Map(restored)
  forms.delete('')
  for (const [value, tag] of restored) {
    if (!value.includes('\r\n')) continue
    const normalized = value.replaceAll('\r\n', '\n')
    if (!forms.has(normalized)) forms.set(normalized, tag)
  }
  if (!forms.size) return text => text

  // A diff may contain the whole file. Only hash long slices after a matching
  // prefix, probing distinct lengths longest first instead of rescanning per value.
  const values = [...forms.keys()].sort((a, b) => b.length - a.length)
  const width = Math.min(8, values[values.length - 1]!.length)
  const initials = new Set<number>()
  const lengths = new Map<string, Set<number>>()
  for (const value of values) {
    initials.add(value.charCodeAt(0))
    const prefix = value.slice(0, width)
    let sizes = lengths.get(prefix)
    if (!sizes) {
      sizes = new Set()
      lengths.set(prefix, sizes)
    }
    sizes.add(value.length)
  }
  return text => {
    // An existing marker is opaque even if a short custom word occurs in it.
    const markers = hasPlaceholder(text) ? bodies(text) : []
    const pieces: string[] = []
    let last = 0
    let m = 0
    scan: for (let i = 0; i < text.length;) {
      const marker = markers[m]
      if (marker && i === marker.start) {
        i = marker.end
        m++
        continue
      }
      const sizes = initials.has(text.charCodeAt(i)) && lengths.get(text.slice(i, i + width))
      if (sizes) {
        for (const size of sizes) {
          const end = i + size
          if (end > (marker?.start ?? text.length)) continue
          const tag = forms.get(text.slice(i, end))
          if (tag === undefined) continue
          pieces.push(text.slice(last, i), tag)
          i = last = end
          continue scan
        }
      }
      i++
    }
    if (!pieces.length) return text
    pieces.push(text.slice(last))
    return pieces.join('')
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** DSH validates the canonical result again before rendering the outer diff.
 * Preserve paths, operation kinds, status codes and other protocol fields. */
export function projectFileResult(name: string, value: unknown, project: Project): unknown {
  function change(item: unknown): unknown {
    if (typeof item === 'string') return project(item)
    if (!record(item)) return item
    const out = { ...item }
    if (typeof item.before === 'string') out.before = project(item.before)
    if (typeof item.after === 'string') out.after = project(item.after)
    return out
  }
  function operation(item: unknown): unknown {
    const out = change(item)
    if (!record(out)) return out
    if (typeof out.message === 'string') out.message = project(out.message)
    if (Array.isArray(out.changes)) out.changes = out.changes.map(change)
    return out
  }
  if (typeof value === 'string') return project(value)
  if (!record(value)) return value
  if (name === 'apply_patch' && Array.isArray(value.operations)) {
    return { ...value, operations: value.operations.map(operation) }
  }
  if (name === 'write' || name === 'edit') return operation(value)
  return value
}
