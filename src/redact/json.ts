/**
 * A byte-preserving JSON string walker, after magpie's internal/redact/json.go
 * `walk`: `fn` is called with every string value (its dotted path, the same
 * audit path once keys are projected, the key it is under, its decoded text,
 * and lossless original path segments), and only changed strings are written
 * again. Everything else, whitespace and escapes included, comes back exactly
 * as it was, so the parts of a request nobody masked stay byte for byte what
 * the agent sent.
 */
export interface StringInfo { start: number; end: number; escaped: boolean }
export type StringFn = (path: string, shown: string, key: string, value: string, segments: readonly string[], info: StringInfo) => string | readonly Edit[]

/**
 * A key as it goes, or undefined to keep it: `path` is where the object
 * holding it is, `shown` its audit path, and `segments` the original parent's
 * lossless path. An object return can project `shown` without rewriting `text`
 * on the wire (docs/adr/0029).
 */
export type KeyFn = (path: string, shown: string, name: string, segments: readonly string[]) => string | { text?: string; shown?: string } | undefined

/** Array syntax metadata allows bounded validators to skip nonnumeric or wrong-sized containers. */
export interface ArrayInfo { start: number; end: number; length: number; numbers: boolean }

/** Observes one complete array literal without changing its JSON type or wire bytes. */
export type ArrayFn = (path: string, shown: string, key: string, raw: string, segments: readonly string[], info: ArrayInfo) => void

/**
 * A change to one string's decoded text: `text` in place of value[start:end].
 * Edits are spliced into the string's literal as it was written, so the
 * escapes around them stay byte for byte (caf\u00e9 is not rewritten as café).
 */
export interface Edit {
  start: number
  end: number
  text: string
}

/** Where each code unit of the decoded string literal text[i:end] starts in text, and its closing quote last. */
function rawOffsets(text: string, i: number, end: number): Int32Array {
  const at: number[] = []
  for (let j = i + 1; j < end - 1; j++) {
    at.push(j)
    if (text.charCodeAt(j) === 0x5c) j += text[j + 1] === 'u' ? 5 : 1
  }
  at.push(end - 1)
  return Int32Array.from(at)
}

/** The walked text, or null when `text` is not one JSON value. */
export function walkJSON(text: string, fn: StringFn, keyFn?: KeyFn, options: { rejectDuplicateKeys?: boolean; arrayFn?: ArrayFn } = {}): string | null {
  const out: string[] = []
  let last = 0

  const ws = (i: number): number => {
    while (i < text.length) {
      const c = text.charCodeAt(i)
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break
      i++
    }
    return i
  }

  /** The end (past the closing quote) of the string literal at i, and whether it has escapes; -1 if unterminated. */
  const str = (i: number): { end: number; escaped: boolean } => {
    let escaped = false
    for (let j = i + 1; j < text.length; j++) {
      const c = text.charCodeAt(j)
      if (c === 0x5c) {
        escaped = true
        j++
      } else if (c === 0x22) {
        return { end: j + 1, escaped }
      }
    }
    return { end: -1, escaped }
  }

  const decode = (i: number, end: number, escaped: boolean): string | undefined => {
    if (!escaped) return text.slice(i + 1, end - 1)
    try {
      const v: unknown = JSON.parse(text.slice(i, end))
      return typeof v === 'string' ? v : undefined
    } catch {
      return undefined
    }
  }

  const join = (path: string, k: string): string => (path === '' ? k : `${path}.${k}`)

  const value = (i: number, path: string, shown: string, key: string, segments: readonly string[]): number => {
    if (i >= text.length) return -1
    const c = text[i]
    if (c === '{') {
      i = ws(i + 1)
      if (text[i] === '}') return i + 1
      const names = options.rejectDuplicateKeys ? new Set<string>() : undefined
      for (;;) {
        if (text[i] !== '"') return -1
        const at = i
        const k = str(i)
        if (k.end < 0) return -1
        const name = decode(i, k.end, k.escaped)
        if (name === undefined) return -1
        // Requests opt in because their parsed metadata must identify every
        // literal occurrence unambiguously; replies keep the legacy behavior.
        if (names?.has(name)) throw new Error('request JSON contains duplicate object keys')
        names?.add(name)
        // Display-only projections keep warned keys out of descendant audit paths
        // without changing the key that the vendor receives (docs/adr/0029).
        const named = keyFn?.(path, shown, name, segments)
        const wireName = typeof named === 'string' ? named : named?.text ?? name
        const shownName = typeof named === 'string' ? named : named?.shown ?? wireName
        const childPath = join(path, name)
        const childShown = join(shown, shownName)
        if (wireName !== name) {
          out.push(text.slice(last, at), JSON.stringify(wireName))
          last = k.end
        }
        i = ws(k.end)
        if (text[i] !== ':') return -1
        i = value(ws(i + 1), childPath, childShown, name, [...segments, name])
        if (i < 0) return -1
        i = ws(i)
        if (text[i] === ',') {
          i = ws(i + 1)
          continue
        }
        if (text[i] === '}') return i + 1
        return -1
      }
    }
    if (c === '[') {
      const start = i
      i = ws(i + 1)
      if (text[i] === ']') {
        options.arrayFn?.(path, shown, key, text.slice(start, i + 1), segments, { start, end: i + 1, length: 0, numbers: true })
        return i + 1
      }
      let numbers = true
      for (let n = 0; ; n++) {
        if (text[i] !== '-' && !/[0-9]/.test(text[i] as string)) numbers = false
        const childPath = join(path, String(n))
        // an array's strings are under the key the array is
        i = value(i, childPath, shown === path ? childPath : join(shown, String(n)), key, [...segments, String(n)])
        if (i < 0) return -1
        i = ws(i)
        if (text[i] === ',') {
          i = ws(i + 1)
          continue
        }
        if (text[i] === ']') {
          options.arrayFn?.(path, shown, key, text.slice(start, i + 1), segments, { start, end: i + 1, length: n + 1, numbers })
          return i + 1
        }
        return -1
      }
    }
    if (c === '"') {
      const s = str(i)
      if (s.end < 0) return -1
      const v = decode(i, s.end, s.escaped)
      if (v === undefined) return -1
      const t = fn(path, shown, key, v, segments, { start: i, end: s.end, escaped: s.escaped })
      if (typeof t !== 'string') {
        if (t.length === 0) return s.end
        // only the edits are written anew: the bytes between them are the literal's own
        const at = s.escaped ? rawOffsets(text, i, s.end) : undefined
        const raw = (d: number): number => (at ? (at[d] as number) : i + 1 + d)
        for (const e of t) {
          out.push(text.slice(last, raw(e.start)), jsonEscape(e.text))
          last = raw(e.end)
        }
      } else if (t !== v) {
        out.push(text.slice(last, i), JSON.stringify(t))
        last = s.end
      }
      return s.end
    }
    let j = i
    while (j < text.length && !',]} \t\r\n'.includes(text[j] as string)) j++
    return j === i ? -1 : j
  }

  const end = value(ws(0), '', '', '', [])
  if (end < 0 || ws(end) !== text.length) return null
  if (last === 0) return text
  out.push(text.slice(last))
  return out.join('')
}

/** `s` as it goes between the quotes of a JSON string. */
export function jsonEscape(s: string): string {
  return JSON.stringify(s).slice(1, -1)
}

/**
 * Whether a string under `key` holds JSON text of its own (a tool call's
 * arguments, whole or streamed in pieces), so the vendor reads it after one
 * more unescaping and a value goes back into it escaped.
 */
export function asJSON(key: string, eventType: string): boolean {
  return key === 'arguments' || key === 'partial_json' || (key === 'delta' && eventType.includes('arguments'))
}

/**
 * Keys whose strings the vendor needs as they are: ids, names and kinds, and
 * what is sealed or encoded. magpie json.go `kept`: a tool's name masked is a
 * 400 on every turn that replays the call.
 */
export const KEPT = new Set([
  'signature', 'encrypted_content', 'data', 'thoughtSignature', 'thought_signature',
  'model', 'id', 'tool_use_id', 'call_id', 'item_id', 'type', 'role',
  'name', 'namespace', 'server_label', 'server_name', 'previous_response_id', 'prompt_cache_key', 'media_type', 'mime_type',
  'mimeType', 'url', 'image_url', 'file_id', 'reasoning_effort', 'effort',
  'stop_reason', 'finish_reason', 'status', 'object', 'event',
])

/** Keys whose strings a vendor sealed with a signature: they go back exactly as it wrote them. */
export const SIGNATURE_KEYS = new Set(['signature', 'thoughtSignature', 'thought_signature', 'encrypted_content'])
