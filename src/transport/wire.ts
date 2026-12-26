import type { Dispatcher } from 'undici'

type Options = Dispatcher.DispatchOptions
type Handler = Dispatcher.DispatchHandler
type Controller = Dispatcher.DispatchController
type HeaderInput = Options['headers']

// ---- headers -------------------------------------------------------------------

/** Every header of `headers`, in any of the forms undici takes (a record, flat pairs, an array of pairs, an iterable), as [name, value] entries. */
function headerEntries(headers: HeaderInput): Array<[string, unknown]> {
  if (!headers) return []
  if (Array.isArray(headers)) {
    if (headers.length > 0 && Array.isArray(headers[0])) {
      return (headers as unknown as Array<[unknown, unknown]>).map(([k, v]) => [String(k), v])
    }
    const out: Array<[string, unknown]> = []
    for (let i = 0; i + 1 < headers.length; i += 2) out.push([String(headers[i]), headers[i + 1]])
    return out
  }
  if (typeof (headers as Iterable<unknown>)[Symbol.iterator] === 'function') {
    return [...(headers as Iterable<[unknown, unknown]>)].map(([k, v]) => [String(k), v])
  }
  return Object.entries(headers as Record<string, unknown>)
}

/**
 * Materialize a one-shot iterable of header pairs once, so observation and the
 * dispatcher read the same headers and undici still receives every field.
 */
export function replayHeaders(headers: HeaderInput): HeaderInput {
  if (!headers || Array.isArray(headers) || typeof headers !== 'object') return headers
  if (typeof (headers as Iterable<unknown>)[Symbol.iterator] !== 'function') return headers
  const flat: unknown[] = []
  for (const [name, value] of headerEntries(headers)) flat.push(name, value)
  return flat as unknown as HeaderInput
}

/** The value of header `name` in any of the forms undici takes, or undefined. */
export function headerValue(headers: HeaderInput, name: string): string | undefined {
  const want = name.toLowerCase()
  for (const [k, v] of headerEntries(headers)) {
    if (k.toLowerCase() === want && v != null) return Array.isArray(v) ? v.join(', ') : String(v)
  }
  return undefined
}

/**
 * `headers` with each header named (in lower case) in `set` given its value
 * there, or taken out where that is null. A header in `set` the request lacks
 * is added only when `add` names it. Nothing to change gives `headers` back
 * as it was; a change gives flat [name, value, …] pairs, the one list form
 * every undici version reads the same way.
 */
export function editHeaders(headers: HeaderInput, set: Readonly<Record<string, string | null>>, add: readonly string[] = []): HeaderInput {
  const entries = headerEntries(headers)
  const has = (k: string): boolean => Object.hasOwn(set, k)
  const present = new Set(entries.map(([k]) => k.toLowerCase()).filter(has))
  const added = add.filter((k) => has(k) && set[k] != null && !present.has(k))
  if (present.size === 0 && added.length === 0) return headers
  const out: Array<string | string[]> = []
  const done = new Set<string>()
  for (const [k, v] of entries) {
    const low = k.toLowerCase()
    if (has(low)) {
      const value = set[low]
      if (value == null || done.has(low)) continue
      done.add(low)
      out.push(k, value)
    } else if (v != null) {
      out.push(k, Array.isArray(v) ? v.map(String) : String(v))
    }
  }
  for (const k of added) out.push(k, set[k] as string)
  return out as unknown as HeaderInput
}

/**
 * Fails one request the way a dispatch handler expects: through its error
 * callback, and never by throwing at the caller of `dispatch`.
 */
export function failRequest(handler: Handler, err: Error): void {
  const controller: Controller = {
    aborted: false,
    paused: false,
    reason: null,
    abort() {},
    pause() {},
    resume() {},
  }
  try {
    handler.onResponseError?.(controller, err)
  } catch {
    // a legacy handler with no onError rethrows: nobody is left to tell
  }
}
