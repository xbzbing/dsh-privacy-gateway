import type { ToolGuard } from '../config.ts'
import type { PreparedWrite } from '../tool-restore.ts'
import { MAX_REPLY_BYTES } from '../transport/limits.ts'
import { fileProjector } from './file-result.ts'
import { externalHosts } from './guard.ts'
import type { ValueTable } from './known.ts'
import { bodies, EGRESS_NAMESPACE, format, MAX_KIND, NAMESPACE, OPEN } from './placeholder.ts'

const bareMarker = new RegExp(`\\b(?:${NAMESPACE}|${EGRESS_NAMESPACE})[ \\t]*[:：][ \\t]*[A-Za-z][A-Za-z0-9_]{0,${MAX_KIND - 1}}[ \\t]*[_:：⟧]`, 'i')
const bracketed = new RegExp(`${OPEN}[ \\t]*((?:DSH|EGRESS)(?:_[A-Za-z]{0,8}|\\b))`, 'gi')

/** A bracket makes even a truncated namespace suspect. Plain prose can name the protocol. */
function hasFileMarker(text: string): boolean {
  if (bareMarker.test(text)) return true
  if (!text.includes(OPEN)) return false
  for (const match of text.matchAll(bracketed)) {
    const prefix = match[1]!.toUpperCase()
    if (NAMESPACE.startsWith(prefix) || EGRESS_NAMESPACE.startsWith(prefix)) return true
  }
  return false
}

// JSON text can spell a marker with Unicode escapes. Inspect the final text
// without rewriting any escape or rejecting unrelated escapes beside a tag.
function checkEscapes(text: string, table: ValueTable): void {
  if (!text.includes('\\u')) return
  const decoded = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  if (decoded !== text && (hasFileMarker(decoded) || table.shapeSpans(decoded).length)) throw new Error('Escaped file marker')
}

// DSH trims Unicode whitespace around some operation headers. A Markdown
// context line starting with three stars is otherwise ordinary file content.
const directive = /^\p{White_Space}*\*\*\* (?:(?:Add File|Delete File|Update File|Move to): |Environment ID:|(?:Begin Patch|End Patch|End of File)\p{White_Space}*$)/u

function checkPatchLine(text: string, at: number): number {
  const start = text.lastIndexOf('\n', at) + 1
  const newline = text.indexOf('\n', at)
  const end = newline < 0 ? text.length : newline
  if (!/^[+ -]/.test(text[start] ?? '') || directive.test(text.slice(start, end))) throw new Error('Unsafe patch substitution')
  return end
}

/** Restore only file payloads. Paths, patch commands and approval text are immutable. */
export function prepareFileWrite(table: ValueTable, session: string | undefined, name: string, input: unknown,
  guard: ToolGuard, warn: () => void): PreparedWrite | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const fields = name === 'write' ? ['content'] : name === 'edit' ? ['old_string', 'new_string'] : name === 'apply_patch' ? ['input'] : []
  if (!fields.length) return
  const args = { ...input } as Record<string, unknown>
  const restored = new Map<string, string>()
  const used: Array<readonly [tag: string, value: string, entry: object]> = []
  let remaining = MAX_REPLY_BYTES
  for (const [key, text] of Object.entries(args)) {
    if (typeof text !== 'string') continue
    const spans = table.shapeSpans(text).map(({ start, end, shape }) => ({ start, end, tag: shape }))
    if (hasFileMarker(text)) {
      for (const found of bodies(text)) {
        const tag = format(found.kind, found.hash, found.namespace)
        if (found.namespace !== NAMESPACE || text.slice(found.start, found.end) !== tag) throw new Error('Invalid file marker')
        spans.push({ start: found.start, end: found.end, tag })
      }
      // Refuse truncated or malformed markers even in a mixed, partly valid write.
      if (!spans.length) throw new Error('Unknown file marker')
    }
    if (!spans.length) {
      checkEscapes(text, table)
      continue
    }
    if (!session) throw new Error('File restoration unavailable for this request')
    if (!fields.includes(key)) throw new Error('Marker outside file content')
    const pieces: string[] = []
    let last = 0
    let lineEnd = -1
    let offset = 0
    const changedLines: number[] = []
    for (const { start, end, tag } of spans.sort((a, b) => a.start - b.start)) {
      const value = table.toolValue(session, tag)
      const entry = table.toolEntry(session, tag)
      if (start < last || value === undefined || entry === undefined) throw new Error('Unresolved file marker')
      used.push([tag, value, entry])
      if (name === 'apply_patch') {
        if (start > lineEnd) {
          lineEnd = checkPatchLine(text, start)
          changedLines.push(start + offset)
        }
        if (/[\r\n]/.test(value)) throw new Error('Unsafe patch substitution')
        offset += value.length - (end - start)
      }
      remaining -= Buffer.byteLength(value)
      if (remaining < 0) throw new Error('File substitution limit exceeded')
      // Inspect gaps before joining. A value starting with letters can hide the
      // cut end of a namespace immediately before its own placeholder.
      const gap = text.slice(last, start)
      if (hasFileMarker(gap)) throw new Error('Incomplete file marker')
      pieces.push(gap, value)
      restored.set(value, tag)
      last = end
    }
    pieces.push(text.slice(last))
    const out = pieces.join('')
    if (hasFileMarker(out) || table.shapeSpans(out).length) throw new Error('Incomplete file substitution')
    checkEscapes(out, table)
    // The assembled line must still be content, even if several values changed.
    for (const at of changedLines) checkPatchLine(out, at)
    args[key] = out
  }
  if (!restored.size) return
  if (guard !== 'off' && Object.values(args).some(value => typeof value === 'string' && externalHosts(value).length)) {
    if (guard === 'block') throw new Error('External host in file operation')
    warn()
  }
  // Keep a per-call snapshot. Concurrent requests can evict entries before
  // the file tool returns its before/after texts for the session diff.
  const authorized = session as string
  return {
    args,
    project: fileProjector(restored),
    authorize: () => used.every(([tag, value, entry]) => table.toolEntry(authorized, tag) === entry && table.toolValue(authorized, tag) === value),
  }
}
