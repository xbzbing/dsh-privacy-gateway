import { isWordChar } from './checks.ts'

/**
 * The placeholder protocol: `⟦DSH_REDACTED:KIND_hash⟧` (docs/adr/0037).
 *
 * The brackets are U+27E6 and U+27E7, which no template language writes and
 * no config file has, and the namespace says what the text is: a value the
 * gateway took out, not one a tool may use. `{{KIND_hash}}` read as a
 * placeholder only by the gateway: a Go template, Helm, Jinja and Vue all
 * write the same braces, so an agent could not tell one from its own
 * variables (issue #2).
 *
 * The kind and the hash stay joined by `_`, as they were inside the braces: a
 * colon there (`API_KEY:hash`) is exactly the `name: value` a secret rule
 * masks, and the gateway would mask its own placeholder a second time
 * wherever the protection in `mask.ts` did not reach — a placeholder inside a
 * placeholder, with the value's mapping lost.
 */

/** The namespace between the brackets: what tells a reader the text is a value the gateway took out. */
export const NAMESPACE = 'DSH_REDACTED'

/**
 * The namespace of a value taken out of a request that leaves this machine for
 * long-term storage (docs/adr/0042). It is deliberately a different namespace:
 * the reply restorer only puts back what it remade itself under NAMESPACE, so a
 * marker that reaches a memory store can never be turned back into the value
 * later, not even after this gateway masked the same text again for a model.
 */
export const EGRESS_NAMESPACE = 'EGRESS_REDACTED'

/** The brackets around a placeholder. */
export const OPEN = '\u27E6'
export const CLOSE = '\u27E7'

/** The longest kind a placeholder names: the masker's own, and a user's rule. */
export const MAX_KIND = 24

/**
 * The longest placeholder the model masker writes: ⟦, the namespace, :, a
 * kind, _, the 8 of the hash, ⟧. A stored marker is longer, and a reply may
 * carry one (a recall hands the model text that holds it, and the model may
 * say it back), but only this tail is ever held back to keep a placeholder
 * from being split across two events: the longer one comes out whole or not
 * at all, and it is never put back either way (docs/adr/0042).
 */
export const MAX_PLACEHOLDER = OPEN.length + NAMESPACE.length + 1 + MAX_KIND + 1 + 8 + CLOSE.length

/** A body's pattern, as the masker writes it and as a model may write it back in another case. */
const BODY_SOURCE = `(${NAMESPACE}|${EGRESS_NAMESPACE})[ \\t]*:[ \\t]*([A-Za-z][A-Za-z0-9_]{0,${MAX_KIND - 1}})[ \\t]*_[ \\t]*([A-Za-z2-7]{8})`

/**
 * The colon shape: a body of exactly one kind and one hash. The brackets may be
 * gone, as they may in `bodies`: a JSON text writes them as `\u27e6`, and the
 * masker reads such a string without a decoded view when it is no tool argument.
 */
const STALE = new RegExp(
  `(?:${OPEN}[ \\t]*)?(${NAMESPACE}|${EGRESS_NAMESPACE})[ \\t]*:[ \\t]*([A-Za-z][A-Za-z0-9_]{0,${MAX_KIND - 1}})[ \\t]*:[ \\t]*([A-Za-z2-7]{8})(?:[ \\t]*${CLOSE})?`,
  'gi',
)

/** A body of one text: no `g`, so reading one leaves no place for the next read to start. */
const BODY_ONE = new RegExp(BODY_SOURCE, 'i')

/** A body in a scan: `g`, and its `lastIndex` is reset before each scan by `bodies`. */
const BODY = new RegExp(BODY_SOURCE, 'gi')

/** Where a placeholder may start: its opening bracket, or a namespace with no bracket. */
const START = new RegExp(`${OPEN}|${NAMESPACE}|${EGRESS_NAMESPACE}`, 'gi')

/** Either namespace, in any case, for the cheap "could this text hold one?" test. */
const ANY_NAMESPACE = new RegExp(`${NAMESPACE}|${EGRESS_NAMESPACE}`, 'i')

/** A placeholder found in a text. */
export interface Found {
  /** Where it starts and ends, the brackets and the spaces inside them included. */
  start: number
  end: number
  /** Which namespace wrote it: the model's own, or the one an egress request used. */
  namespace: string
  kind: string
  hash: string
}

/**
 * The placeholder of `kind` with `hash`, whatever case it is given in. The
 * hash is the first 8 base32 characters of HMAC-SHA256(key, kind NUL value),
 * so the same value is the same placeholder every time (docs/adr/0002). The
 * namespace is not optional: the two of them are the whole difference between
 * a placeholder a reply may put back and one it may not (docs/adr/0042).
 */
export function format(kind: string, hash: string, namespace: string): string {
  return `${OPEN}${namespace}:${kind.toUpperCase()}_${hash.toLowerCase()}${CLOSE}`
}

/** The kind `p`, a placeholder, names; `''` where it names none. */
export function kindOf(p: string): string {
  const m = BODY_ONE.exec(p)
  return m ? (m[2] as string).toUpperCase() : ''
}

/**
 * Where `s` has a placeholder, left to right, none overlapping: the body the
 * masker writes, or one a model wrote back with a bracket changed, dropped or
 * spaced, or in another case. The span takes in the brackets and the spaces
 * inside them, so a value put back replaces them too.
 *
 * A body with no namespace is no placeholder: `API_KEY_k3v9x2mq` is also a
 * name and a word, and putting a value there is a guess. A guess that is
 * wrong sends a value where it was not meant to go; a placeholder left as it
 * is only fails to put one back.
 */
export function bodies(s: string): Found[] {
  // `matchAll` starts a global pattern where its `lastIndex` stands, and a
  // scan leaves it at the last match: without this, a scan that follows a read
  // of another text would start inside that text's placeholder (ADR-0037)
  BODY.lastIndex = 0
  const out: Found[] = []
  for (const m of s.matchAll(BODY)) {
    const a = m.index
    const z = a + m[0].length
    // the spaces inside the brackets go with them; one with no bracket beside
    // a word is part of a longer word, as a placeholder's body always was
    let start = a
    let after = a
    while (after > 0 && (s[after - 1] === ' ' || s[after - 1] === '\t')) after--
    const opened = after > 0 && s[after - 1] === OPEN
    if (opened) start = after - 1
    else if (start > 0 && isWordChar(s[start - 1] as string)) continue
    let end = z
    let before = z
    while (before < s.length && (s[before] === ' ' || s[before] === '\t')) before++
    const closed = before < s.length && s[before] === CLOSE
    if (closed) end = before + 1
    else if (end < s.length && isWordChar(s[end] as string)) continue
    out.push({ start, end, namespace: (m[1] as string).toUpperCase(), kind: m[2] as string, hash: m[3] as string })
  }
  return out
}

/** Whether `s` holds what reads as a placeholder: the brackets, or a namespace in any case. */
export function hasPlaceholder(s: string): boolean {
  if (s.includes(OPEN)) return true
  // a plain test rather than an upper-cased copy: this runs on every string of
  // every request, and long tool output would be copied whole for it
  return ANY_NAMESPACE.test(s)
}

/** A placeholder in the colon shape ADR-0037 rejected, as a text written before it may quote one. */
export interface Stale {
  start: number
  end: number
  kind: string
}

/**
 * `⟦DSH_REDACTED:KIND:hash⟧`, the shape this decision weighed and turned down.
 * A memory or a document written before the `_` form may quote one, and a model
 * may write one from the same text: the masker must not read `KIND:` as a name
 * and mask the hash again, which puts a placeholder inside a placeholder and
 * loses what the text said (docs/adr/0037).
 *
 * Protection only: the gateway never writes one, never restores a value from
 * it, and never counts it as a placeholder. The hash is exactly the eight
 * base32 characters `bodies` reads, so wrapping a value between the brackets is
 * no way past the rules.
 */
export function stalePlaceholders(s: string): Stale[] {
  if (!s.includes(NAMESPACE) && !s.includes(EGRESS_NAMESPACE)) return []
  STALE.lastIndex = 0
  const out: Stale[] = []
  for (const m of s.matchAll(STALE)) out.push({ start: m.index, end: m.index + m[0].length, kind: (m[2] as string).toUpperCase() })
  return out
}

/**
 * Whether `s` starts with a placeholder: a masked URL's host is one the
 * placeholders cut short, so the part before the colon begins with the
 * opening bracket or a namespace. A name that merely holds the namespace in
 * passing does not start with one, and stays a host the gateway looks at
 * (docs/adr/0037).
 */
export function startsWithPlaceholder(s: string): boolean {
  if (s.startsWith(OPEN)) return true
  const upper = s.toUpperCase()
  return upper.startsWith(NAMESPACE) || upper.startsWith(EGRESS_NAMESPACE)
}

/**
 * How much of the end of `s` may be the start of a placeholder the next piece
 * of a stream finishes: from a ⟦ or a namespace on, up to a body that is not
 * whole yet, or a last word that starts the namespace (`d`, `ds`, `dsh_`).
 */
export function tailLen(s: string): number {
  const at = startOf(s)
  if (at >= 0) {
    const t = s.slice(at)
    if (t.length <= MAX_PLACEHOLDER + 4 && couldStart(t)) return t.length
  }
  // a word that is only the start of the namespace may go on as one; it is let
  // out unchanged where the next event is another text
  let i = s.length
  while (i > 0 && isWordChar(s[i - 1] as string)) i--
  const w = s.slice(i)
  if (w !== '' && w.length < NAMESPACE.length && NAMESPACE.startsWith(w.toUpperCase())) return w.length
  return 0
}

/** Where the last run that may open a placeholder starts, the bracket before its namespace included; -1 where none. */
function startOf(s: string): number {
  let open = -1
  let ns = -1
  for (const m of s.matchAll(START)) {
    if (s[m.index] === OPEN) open = m.index
    else ns = m.index
  }
  if (ns < 0) return open
  // the bracket right before the namespace is the placeholder's own start, and
  // a tail cut there must hold it too: `⟦DSH_REDACTED` is one run
  if (open >= 0 && open < ns && s.slice(open + 1, ns).trim() === '') return open
  return ns
}

/** Whether `t`, a tail of a text, may still become a placeholder with more characters after it. */
function couldStart(t: string): boolean {
  let i = 0
  if (t[i] === OPEN) i++
  i = skip(t, i)
  for (let k = 0; k < NAMESPACE.length; k++) {
    if (i >= t.length) return true
    if ((t[i] as string).toUpperCase() !== NAMESPACE[k]) return false
    i++
  }
  i = skip(t, i)
  if (i >= t.length) return true
  if (t[i] !== ':') return false
  const from = skip(t, i + 1)
  i = from
  while (i < t.length && isWordChar(t[i] as string)) i++
  const body = t.slice(from, i)
  if (body.length > MAX_KIND + 1 + 8) return false
  i = skip(t, i)
  // a closing bracket means the placeholder is whole and goes back now; any
  // other character after the body means this is text, not a placeholder
  if (i < t.length) return false
  // a whole body with no bracket yet is held: one bracket dropped is still one
  return true
}

function skip(s: string, i: number): number {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++
  return i
}
