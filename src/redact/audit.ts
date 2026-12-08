import { decodedView } from './find.ts'
import { jsonEscape, walkJSON } from './json.ts'
import type { Masker } from './mask.ts'
import { bodies } from './placeholder.ts'

/**
 * The audit boundary of a record (docs/adr/0008, 0019): every string a record
 * keeps is projected again under the rules in force when it is written, so a
 * value a later rule learns still cannot show up in a record kept from before
 * it. A projection replaces the known literals as text, independently of the
 * wire exemptions the model path has, and then reads what is left with the
 * audit masker.
 */

/** The length of the index a position is looked up by: the first four characters of a form. */
const GRAM = 4

/** The bits of the index over first grams: a form past this many collides more, and still matches. */
const INDEX_BITS = 1 << 20

/** A 20-bit hash of the four characters at s[i], a gram the index and the scan share. */
function gram(s: string, i: number): number {
  const g = (s.charCodeAt(i) ^ (s.charCodeAt(i + 1) << 7) ^ (s.charCodeAt(i + 2) << 14) ^ (s.charCodeAt(i + 3) << 21)) >>> 0
  return Math.imul(g, 2654435761) >>> 12
}

/**
 * One text as a record may keep it, built from a value set. Two things make it
 * affordable at `maxValues`: the forms are indexed by their first gram, so a
 * position no form can start at costs one bit test rather than a scan of every
 * value, and the whole thing is built once per value set rather than once per
 * record field (`AuditProjection`).
 */
export interface LiteralProjection {
  /** `text` with each known form replaced by its placeholder; a placeholder already in the text is left whole. */
  (text: string): string
}

/**
 * One value set as the scan reads it: the forms, the lengths they have, and a
 * bit per first gram. A position no form can start at costs one bit test
 * instead of a scan of every value, which is what makes a projection over
 * `maxValues` affordable per record field.
 */
interface ScanIndex {
  readonly byForm: ReadonlyMap<string, string>
  /** Longest first: where two forms start at one place, the longer is the value. */
  readonly lengths: readonly number[]
  /** Whether some form is shorter than a gram, and so cannot be found by the bit test. */
  readonly hasShort: boolean
  readonly bits: Uint32Array
}

function buildIndex(pairs: Iterable<readonly [string, string]>): ScanIndex {
  const byForm = new Map<string, string>()
  for (const [form, replacement] of pairs) byForm.set(form, replacement)
  const lengths = [...new Set([...byForm.keys()].map((form) => form.length))].sort((a, b) => b - a)
  const bits = new Uint32Array(INDEX_BITS / 32)
  for (const form of byForm.keys()) {
    if (form.length < GRAM) continue
    const g = gram(form, 0)
    bits[g >>> 5] = ((bits[g >>> 5] as number) | (1 << (g & 31))) >>> 0
  }
  return { byForm, lengths, hasShort: lengths.some((length) => length < GRAM), bits }
}

/** Where `s` has a form of `index`, left to right, the longest at each place, none overlapping. */
function scanForms(s: string, index: ScanIndex, visit: (start: number, end: number, replacement: string) => void): void {
  const { byForm, lengths, hasShort, bits } = index
  if (byForm.size === 0) return
  let i = 0
  while (i < s.length) {
    const bloomed = i + GRAM <= s.length && (((bits[gram(s, i) >>> 5] as number) >>> (gram(s, i) & 31)) & 1) === 1
    let found: string | undefined
    if (bloomed || hasShort) {
      for (const length of lengths) {
        if (length >= GRAM && !bloomed) continue
        if (i + length > s.length) continue
        const form = s.slice(i, i + length)
        if (byForm.has(form)) {
          found = form
          break
        }
      }
    }
    if (found === undefined) {
      i++
      continue
    }
    visit(i, i + found.length, byForm.get(found) as string)
    // A match is consumed whether or not the caller wrote it, as the
    // alternation this replaces consumed it: the scan goes on after it.
    i += found.length
  }
}

/**
 * A projector over `known`, as the scan that replaces the alternation over every
 * form. `standIns` names the texts that must come through whole (a placeholder,
 * a made-up key): they are opaque atoms, and a form that only matches inside one
 * is not one of the values this text holds.
 */
export function literalProjector(known: ReadonlyArray<readonly [string, string]>, standIns: readonly string[] = known.map(([, placeholder]) => placeholder), maxLength = Infinity): LiteralProjection {
  const forms: Array<readonly [string, string]> = []
  for (const [value, placeholder] of warnedForms(known)) {
    if (value.length > maxLength) continue
    const decoded = decodedView(value).text
    for (const candidate of [value, decoded, decodedView(decoded).text]) {
      if (candidate !== '') for (const form of [candidate, candidate.toLowerCase(), candidate.toUpperCase()]) forms.push([form, placeholder])
    }
  }
  const index = buildIndex(forms)
  const atoms = buildIndex(standIns.filter((atom) => atom !== '').map((atom): [string, string] => [atom, atom]))
  return (text) => {
    if (index.byForm.size === 0 || text === '') return text
    // The text may hold a value with its escapes, so it is read as written and
    // once more decoded, as the alternation did; each view's places map back.
    const views: Array<{ text: string; at?: Int32Array }> = [{ text }]
    for (let n = 0; n < 2; n++) {
      const prior = views[views.length - 1] as { text: string; at?: Int32Array }
      if (!prior.text.includes('\\')) break
      const view = decodedView(prior.text)
      if (view.text === prior.text) break
      views.push({ text: view.text, at: prior.at ? Int32Array.from(view.at, (at) => prior.at?.[at] as number) : view.at })
    }
    const edits: Array<{ start: number; end: number; text: string }> = []
    for (const view of views) {
      const s = view.text
      const opaque = new Uint8Array(s.length)
      // Every placeholder already in the text is opaque, whether this value set
      // knows it or not: a row written by an earlier process, a value the table
      // has since dropped, or an egress marker — which never enters the table at
      // all (docs/adr/0042). Rewriting one would nest a placeholder inside a
      // placeholder and lose the mapping the text came with.
      for (const found of bodies(s)) {
        for (let k = found.start; k < found.end; k++) opaque[k] = 1
      }
      // A made-up key or a placeholder `bodies` leaves out because a word
      // character sits against it is still whole when the set names it.
      scanForms(s, atoms, (start, end) => {
        for (let k = start; k < end; k++) opaque[k] = 1
      })
      scanForms(s, index, (start, end, replacement) => {
        for (let k = start; k < end; k++) if (opaque[k] === 1) return
        edits.push({ start: view.at?.[start] ?? start, end: view.at?.[end] ?? end, text: replacement })
      })
    }
    edits.sort((a, b) => a.start - b.start || b.end - a.end)
    const out: string[] = []
    let last = 0
    for (const edit of edits) {
      if (edit.start < last) continue
      out.push(text.slice(last, edit.start), edit.text)
      last = edit.end
    }
    out.push(text.slice(last))
    return out.join('')
  }
}

/**
 * The projection one engine projects with: built from its current rules and
 * values when first needed, and again whenever either changes. `version` names
 * the value set and the rules as one number, so a stale projection is thrown
 * away rather than used: a record written after a value was learned must not be
 * projected with the set from before it.
 */
export class AuditProjection {
  readonly #version: () => number
  readonly #masker: () => Masker
  readonly #forms: () => ReadonlyArray<readonly [string, string]>
  #built: { version: number; project: LiteralProjection } | undefined

  constructor(version: () => number, masker: () => Masker, forms: () => ReadonlyArray<readonly [string, string]>) {
    this.#version = version
    this.#masker = masker
    this.#forms = forms
  }

  /** `text` as a record may keep it, or undefined where the projection itself failed (the field is then left out). */
  project(text: string): string | undefined {
    try {
      const version = this.#version()
      if (this.#built === undefined || this.#built.version !== version) {
        // Audit text is short by construction; long forms only make the index
        // bigger without ever matching.
        this.#built = { version, project: literalProjector(this.#forms(), undefined, 1024) }
      }
      return projectWith(this.#masker(), this.#built.project, text)
    } catch {
      return undefined
    }
  }
}

/**
 * A projection over `forms` built for one caller: a request whose own values
 * are not remembered (an egress body, docs/adr/0042) still has to hide them in
 * the record it writes, and building a set for one request is cheaper than
 * keeping every one-way value for the whole process.
 */
export function oneShotProjection(masker: Masker, forms: readonly (readonly [string, string])[]): (text: string) => string | undefined {
  try {
    const project = literalProjector(forms, undefined, 1024)
    return (text) => projectWith(masker, project, text)
  } catch {
    return () => undefined
  }
}

/** One text through the literals and then the audit rules; undefined where either failed. */
function projectWith(masker: Masker, project: LiteralProjection, text: string): string | undefined {
  try {
    return masker.preview(project(text)).text
  } catch {
    return undefined
  }
}

/**
 * Warned literals can use noncanonical escapes without exposing decoded values
 * or corrupting protocol atoms.
 */
export function warnedView(text: string, warned: MaskResultWarned, standIns: readonly string[]): string {
  if (!warned?.length) return text
  try {
    const project = literalProjector(warned, standIns)
    const out = walkJSON(text, (_path, _shown, _key, value) => project(value), (_path, _shown, name) => {
      const safe = project(name)
      return safe === name ? undefined : safe
    })
    return out === null ? '' : project(out)
  } catch {
    return ''
  }
}

type MaskResultWarned = ReadonlyArray<readonly [written: string, placeholder: string]> | undefined

/** Each warned value in the forms a body may have it in: as it is, escaped once (a JSON string) and twice (a tool call's arguments). */
function warnedForms(warned: ReadonlyArray<readonly [string, string]> | undefined): Array<[string, string]> {
  const out: Array<[string, string]> = []
  for (const [w, p] of warned ?? []) {
    const once = jsonEscape(w)
    out.push([w, p])
    if (once !== w) out.push([once, p], [jsonEscape(once), p])
  }
  return out
}
