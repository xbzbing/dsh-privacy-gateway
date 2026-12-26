import { cookieSpans, type CookieOptions } from './cookie.ts'
import { decodedView, hint, inRaw, inStrings, lowerASCII, ruleSpans, SentMemo, wordSpans, type DecodedView } from './find.ts'
import { noIDs, noNumbers, PERSONAL_KINDS, type Finder, type Found } from './ids.ts'
import { multilineSpans } from './multiline.ts'
import { egressTagFrom, egressTagOf, tagOf } from './key.ts'
import type { KnownSpan, ValueTable } from './known.ts'
import { bodies, hasPlaceholder, NAMESPACE, stalePlaceholders } from './placeholder.ts'
import { KNOWN_KIND_SET } from './kinds.ts'
import { rules } from './rules.ts'
import { CRYPTO_BUDGET, MAX_KEYPAIR_TEXT, cryptoSpans, publicWalletHex, type CryptoBudget } from './crypto.ts'
import { mnemonicSpans } from './mnemonic.ts'
import { phoneSpans } from './phones.ts'
import { shapeOf, splitName } from './shape.ts'
import { asJSON, KEPT, walkJSON, type ArrayInfo, type Edit } from './json.ts'
import { envBlockRanges, TOOL_ROOTS, under, type Range } from '../protect.ts'

export interface MaskOptions {
  /** API keys, tokens, passwords, private keys, mnemonic phrases and cookies. */
  secrets: boolean
  /** Emails, phone numbers, ID and bank card numbers. */
  personal?: boolean
  protectEnvBlock: boolean
  protectTools: boolean
  /** The user's own words (a project's code name), masked wherever they are, as written. */
  words?: readonly string[]
  /** Values sent as written whichever finder finds them: each a whole value, in any case. */
  allow?: readonly string[]
  cookies?: CookieOptions
  /** Kinds whose values are not masked: warn sends them as written, block stops the request. Each is recorded. */
  actions?: Readonly<Record<string, 'warn' | 'block'>>
  /** A secret goes as a made-up key of its own form, not a placeholder, where it can (docs/adr/0015). */
  shape?: boolean
  /** Each hit of a request body says where it was and the text around it, as sent (docs/adr/0024). */
  context?: boolean
  /** A JSON key that reads as a value is masked too, the protocol's own keys aside (docs/adr/0029). */
  maskKeys?: boolean
  /**
   * A one-way request that leaves this machine for long-term storage
   * (docs/adr/0042): every value goes as an EGRESS_REDACTED marker, never as a
   * made-up key, and nothing is remembered, so no reply restorer can put a
   * value back from what this request wrote.
   */
  egress?: boolean
}

/** Where in a request body a value was: the string's dotted path, and the role and block type around it. */
export interface Place {
  path: string
  role?: string
  type?: string
}

/** One value masked, as the record keeps it: never the value itself. */
export interface Hit {
  placeholder: string
  kind: string
  by: Finder
  /** Its first characters: a key's prefix (sk-) and a few after it, or a cookie's name (docs/adr/0019). */
  head: string
  /** Its last characters, where it is long enough to spare them. */
  tail?: string
  len: number
  /** Not masked: sent as written (warn) or the request stopped (block). The placeholder is the one it would have had. */
  action?: 'warn' | 'block'
  /** The text just before and after it as it went, every value found there already its placeholder (docs/adr/0024). */
  before?: string
  after?: string
  /** Where in the request body it was. */
  at?: Place
}

/** How many characters of context each side keeps. */
export const CONTEXT_CHARS = 80

/** The last (`end`) or first `n` characters of `s` with its runs of white space made one space. */
export function clip(s: string, n: number, end: boolean): string {
  const flat = s.replace(/\s+/g, ' ')
  const chars = [...flat]
  if (chars.length <= n) return flat
  return end ? `…${chars.slice(-n).join('')}` : `${chars.slice(0, n).join('')}…`
}

/** The role and block type along a structural path, the innermost of each. */
export function placeOf(doc: unknown, path: string, segments: readonly string[] = path.split('.')): Place {
  const place: Place = { path }
  let node: unknown = doc
  for (const seg of segments) {
    if (typeof node !== 'object' || node === null) break
    if (!Array.isArray(node)) {
      const o = node as Record<string, unknown>
      if (typeof o.role === 'string') place.role = o.role
      if (typeof o.type === 'string') place.type = o.type
    }
    node = Object.hasOwn(node, seg) ? (node as Record<string, unknown>)[seg] : undefined
  }
  return place
}

export interface MaskResult {
  text: string
  /** How many values were swapped for placeholders. */
  n: number
  hits: Hit[]
  /** The request body's `model`, where it names one (maskJSON). */
  model?: string
  /** Each warned value as written in its string, with its placeholder: for the vendor view only, never kept (docs/adr/0016). */
  warned?: Array<[written: string, placeholder: string]>
  /** Request-only audit projection inputs, never persisted or returned by preview. */
  trueforms?: Array<[value: string, placeholder: string]>
}

/** Unsupported array types carry no input data in their error or cause. */
export class PrivateArrayTypeError extends Error {
  constructor(reason: 'type' | 'size' = 'type') {
    super(reason === 'type' ? 'private key arrays in structured JSON cannot be safely replaced without changing their type' :
      'private key array text exceeds the safe exact-restoration limit')
    this.name = 'PrivateArrayTypeError'
  }
}

/** A key holding an identifier the vendor matches against another (tool_call_id against its call's id). */
function isID(key: string): boolean {
  return key === 'id' || key === 'ids' || key.endsWith('_id') || key.endsWith('_ids') || key.endsWith('Id') || key.endsWith('Ids')
}

/**
 * The request's own keys whose values the agent defines for the vendor to read
 * as structure (magpie json.go `defKeys`): only a description in them is masked.
 */
const DEF_KEYS = [
  'tools', 'tool_choice', 'functions', 'function_call', 'toolConfig', 'tool_config',
  'response_format', 'text', 'reasoning', 'include', 'output_format', 'output_config',
  'generationConfig', 'generation_config', 'stream_options', 'client_metadata',
]

/** Root fields that identify a model-request candidate, before duplicate members are checked. */
const MODEL_ROOT_KEYS = ['messages', 'input', 'contents', 'prompt']

/** Known protocol container names are structural only at the request's root. */
const ROOT_KEYS = new Set([...MODEL_ROOT_KEYS, ...DEF_KEYS, 'system', 'instructions', 'systemInstruction'])

/** Responses input items that carry tools. */
const DEF_ITEMS = new Set(['additional_tools', 'tool_search_output'])

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Validate the parsed byte values, not one particular JSON number or whitespace spelling. */
function canonicalKeypair(raw: string, info: ArrayInfo, room: CryptoBudget): string | undefined {
  if (info.length !== 64 || !info.numbers) return undefined
  const value: unknown = JSON.parse(raw)
  return canonicalKeypairValue(value, room)
}

function canonicalKeypairValue(value: unknown, room: CryptoBudget): string | undefined {
  if (!Array.isArray(value) || value.length !== 64 || !value.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) return undefined
  const canonical = JSON.stringify(value)
  return cryptoSpans(canonical, room).some((f) => f.start === 0 && f.end === canonical.length) ? canonical : undefined
}

/**
 * Whether one bare JSON array is a verified keypair, which has no string form a
 * store could use: the model path refuses such a body, and so does egress
 * (docs/adr/0041, 0042). The budget is per call, as each body gets its own.
 */
export function isVerifiedKeypair(raw: string, info: ArrayInfo, budget: CryptoBudget = { left: CRYPTO_BUDGET }): boolean {
  return canonicalKeypair(raw, info, budget) !== undefined
}

/**
 * A chat (`messages`), Responses (`input`), Gemini and Vertex (`contents`) or
 * a completion (`prompt`, and `input` as one string) request, or one message of
 * one: the shapes this gateway rewrites.
 */
export function isModelRequest(doc: unknown): doc is Record<string, unknown> {
  if (!isObject(doc)) return false
  return (
    Array.isArray(doc.messages) ||
    Array.isArray(doc.input) ||
    typeof doc.input === 'string' ||
    Array.isArray(doc.contents) ||
    typeof doc.prompt === 'string' ||
    isMessageEnvelope(doc)
  )
}

/** The roles a message carries: the vocabulary that tells one apart from a body that merely has a `role` field. */
const MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])

/**
 * One message on its own instead of a request holding them: `role` and
 * `content`, which is exactly what the walker already rewrites at
 * `messages.<i>`. The session upload of a memory service sends each message
 * this way when its batch endpoint is unavailable
 * (`@openviking/dsh-memory-plugin`, `shared/batch-send.mjs:61`), so the same
 * content left under a shape nothing recognised (docs/adr/0001). The role has
 * to be a conversation role and the content a body of it, so a request that
 * merely names one is not rewritten.
 */
function isMessageEnvelope(doc: Record<string, unknown>): boolean {
  const role = doc.role
  if (typeof role !== 'string' || !MESSAGE_ROLES.has(role.toLowerCase())) return false
  return typeof doc.content === 'string' || Array.isArray(doc.content)
}

function definitions(doc: Record<string, unknown>): Array<readonly string[]> {
  const defs: Array<readonly string[]> = []
  for (const k of DEF_KEYS) {
    if (!(k in doc)) continue
    // Responses' text is the output's settings; a prompt's text is a string
    if (k === 'text' && !isObject(doc[k])) continue
    defs.push([k])
  }
  const items = doc.input
  if (Array.isArray(items)) {
    items.forEach((it, i) => {
      if (isObject(it) && typeof it.type === 'string' && DEF_ITEMS.has(it.type)) defs.push(['input', String(i), 'tools'])
    })
  }
  return defs
}

/** Paths of tool calls' arguments as objects (Anthropic tool_use input, Gemini functionCall args): their keys are the tool's. */
function argPaths(doc: unknown): Array<readonly string[]> {
  const args: Array<readonly string[]> = []
  const visit = (path: readonly string[], key: string, v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach((c, i) => visit([...path, String(i)], key, c))
      return
    }
    if (!isObject(v)) return
    const t = typeof v.type === 'string' ? v.type : ''
    for (const [k, c] of Object.entries(v)) {
      const p = [...path, k]
      if ((k === 'input' && (t === 'tool_use' || t === 'server_tool_use')) || (k === 'args' && (key === 'functionCall' || key === 'function_call')) || (k === 'arguments' && key === 'function' && isObject(c))) {
        args.push(p)
        continue
      }
      visit(p, k, c)
    }
  }
  visit([], '', doc)
  return args
}

function keepIn(path: readonly string[], key: string, s: string, args: Array<readonly string[]>, defs: Array<readonly string[]>): boolean {
  if (s.startsWith('data:')) return true
  if (under(path, args)) return false
  if (under(path, defs)) return key !== 'description'
  return KEPT.has(key) || isID(key)
}

/** Keys whose strings are URLs the vendor may fetch: a signed one must go as it is, byte for byte. */
const URL_KEYS = new Set(['url', 'image_url'])

/** A URL carrying a signature: masking any part of it breaks the fetch it was made for. */
const SIGNED_URL = /[?&](?:X-Amz-(?:Signature|Credential|Security-Token)|X-Goog-(?:Signature|Credential)|Signature|sig|hmac|token|access_token)=/i

function isSignedURL(s: string): boolean {
  return SIGNED_URL.test(s)
}

/**
 * Whether `path` is text the host writes: the system prompt of a chat, the
 * `system` blocks of Anthropic, the `instructions` of Responses, Gemini's
 * `systemInstruction`. Only there is an `<env>` block protected: a user
 * message, a tool result or a tool's arguments may quote one by accident, and
 * protecting it would send the rest of that string in the clear (ADR-0004).
 */
function hostEnvPath(path: readonly string[], doc: Record<string, unknown>): boolean {
  const root = path[0]
  if (root === 'instructions' || root === 'system' || root === 'systemInstruction') return true
  if ((root !== 'messages' && root !== 'input') || path.length < 3) return false
  const index = path[1]
  if (index === undefined || !/^(0|[1-9]\d*)$/.test(index)) return false
  const list = doc[root]
  const item = Array.isArray(list) ? list[Number(index)] : undefined
  if (!isObject(item)) return false
  return item.role === 'system' || item.role === 'developer'
}

/**
 * Whether a key goes as it is: the protocol's own keys (a masked `role` or
 * `type` is a request the vendor cannot read), the keys the agent defines for
 * the vendor to read as structure, and a tool call's argument names, which are
 * the tool's own schema (docs/adr/0029).
 */
function keepKey(path: readonly string[], name: string, args: Array<readonly string[]>, defs: Array<readonly string[]>): boolean {
  if (KEPT.has(name) || isID(name)) return true
  if (path.length === 0 && ROOT_KEYS.has(name)) return true
  const child = [...path, name]
  return under(child, args) || under(child, defs)
}

function overlaps(f: { start: number; end: number }, r: Range): boolean {
  return f.start < r.end && f.end > r.start
}

/** A value found in JSON text, as the vendor and the agent read it: a JSON string's text unescaped. */
function unescaped(v: string): string {
  if (!v.includes('\\')) return v
  try {
    const u: unknown = JSON.parse(`"${v}"`)
    return typeof u === 'string' ? u : v
  } catch {
    return v
  }
}

/** Where one string is masked: the host it goes to (SentMemo), and whether nothing is remembered (a preview). */
interface Pass {
  route: string
  preview: boolean
  hits: Hit[]
  /** Ed25519 derivations left for this request; created on first use. */
  budget?: CryptoBudget
  warned?: Array<[string, string]>
  trueforms?: Array<[string, string]>
  /** A key's audit text, independent of its wire text. */
  shown?: string
  /** The string being masked is at this place; set while maskJSON keeps context. */
  at?: Place
}

/**
 * Swaps the secrets of a model request for placeholders, by magpie's
 * semantics (internal/redact/redact.go `mask`, json.go `MaskJSON`).
 */
export class Masker {
  readonly #key: Uint8Array
  readonly #table: ValueTable
  readonly #options: MaskOptions
  readonly #memo: SentMemo
  readonly #allow: Set<string>
  readonly #fingerprint: string

  constructor(key: Uint8Array, table: ValueTable, options: MaskOptions, memo: SentMemo = new SentMemo()) {
    this.#key = key
    this.#table = table
    this.#options = options
    this.#memo = memo
    this.#allow = new Set((options.allow ?? []).map((a) => a.trim().toLowerCase()).filter((a) => a !== ''))
    this.#fingerprint = `${options.secrets ? 1 : 0}${options.personal ? 1 : 0}`
  }

  /** The placeholder `value` of `kind` goes as, remembered for the reply. */
  placeholder(kind: string, value: string): string {
    const p = tagOf(this.#key, kind, value)
    this.#table.put(p, kind, value)
    return p
  }

  /**
   * What `value` of `kind` goes as: a made-up key of its form where shape is
   * on and it can be one (its name, as in API_KEY=…, stays), else its
   * placeholder. `id` is the placeholder or made-up key, as the record keeps it.
   */
  #standIn(kind: string, value: string, preview: boolean): { text: string; id: string } {
    // An egress request is one-way: the marker names the kind and the value's
    // hash, but no table keeps the value, and the restorer does not know the
    // namespace (docs/adr/0042).
    if (this.#options.egress) {
      const id = egressTagOf(this.#key, kind, value)
      return { text: id, id }
    }
    if (this.#options.shape) {
      const [name, k] = splitName(value)
      const f = shapeOf(this.#key, kind, k)
      if (f !== undefined && (preview ? this.#table.canShape(f, k) : this.#table.putShape(f, kind, k))) return { text: name + f, id: f }
    }
    const p = preview ? tagOf(this.#key, kind, value) : this.placeholder(kind, value)
    return { text: p, id: p }
  }

  /**
   * `text` with every model placeholder in it rewritten as the egress marker of
   * the same value (docs/adr/0042). The head is derived again, so the stored
   * marker names nothing this gateway can put a value back from, even for a
   * value it masked for a model a moment earlier.
   */
  adoptEgress(text: string): string {
    const found = bodies(text)
    if (found.length === 0) return text
    let out = text
    // from the end: a replacement changes this span only, so the spans before it
    // keep their offsets whatever the two namespaces' lengths are
    for (let i = found.length - 1; i >= 0; i--) {
      const f = found[i] as { start: number; end: number; namespace: string; kind: string; hash: string }
      if (f.namespace !== NAMESPACE) continue
      // The kind is content the text brought along. The gateway only ever
      // writes its own kinds, so anything else is text pretending to be one,
      // and a key can be short enough to sit in a kind: it is not carried over
      // (docs/adr/0042).
      const kind = KNOWN_KIND_SET.has(f.kind.toUpperCase()) ? f.kind : 'CUSTOM'
      out = `${out.slice(0, f.start)}${egressTagFrom(this.#key, kind, f.hash)}${out.slice(f.end)}`
    }
    return out
  }

  #covers = (kind: string): boolean => {
    if (kind === 'TERM') return true
    return PERSONAL_KINDS.has(kind) ? this.#options.personal === true : this.#options.secrets
  }

  /**
   * Masks one string. `escaped` says it holds JSON text of its own (a tool
   * call's arguments): the finders read it as the vendor does, no value starts
   * or ends inside an escape or crosses a string's quote, and what is
   * remembered is the value unescaped, so the reply gets back what the agent
   * wrote. Nothing inside `keep` is touched.
   */
  maskText(raw: string, escaped = false, keep: readonly Range[] = [], at?: Place, trueforms?: Array<[string, string]>, budget?: CryptoBudget): MaskResult {
    // Audit values use an explicit request-owned sink, never the public text result.
    const pass: Pass = { route: '', preview: false, hits: [], ...(budget ? { budget } : {}), ...(trueforms ? { trueforms } : {}), ...(this.#options.context && at ? { at } : {}) }
    const { text, n } = this.#mask(raw, escaped, keep, pass)
    return { text, n, hits: pass.hits }
  }

  /** maskText with nothing remembered: each value goes as the placeholder it would have (`/privacy test`). */
  preview(raw: string, budget?: CryptoBudget): MaskResult {
    const pass: Pass = { route: '', preview: true, hits: [], ...(budget ? { budget } : {}) }
    const { text, n } = this.#mask(raw, false, [], pass)
    return { text, n, hits: pass.hits }
  }

  /**
   * The key `raw` as it goes, masked like any other string: it has no text
   * around it to keep and no place of its own, so the caller names where it
   * was. A key that reads as no value comes back as it is, with no hits
   * (docs/adr/0029).
   */
  maskKey(raw: string, route: string, trueforms?: Array<[string, string]>, budget?: CryptoBudget): MaskResult & { shown: string } {
    const pass: Pass = { route, preview: false, hits: [], warned: [], shown: raw, ...(budget ? { budget } : {}), ...(trueforms ? { trueforms } : {}) }
    if (this.#options.context) pass.at = { path: '' }
    const { text, n } = this.#mask(raw, false, [], pass)
    return { text, n, hits: pass.hits, shown: pass.shown ?? text, ...(pass.warned?.length ? { warned: pass.warned } : {}) }
  }

  /**
   * The values of a string; with `view` (escaped), the finders read its text
   * and the values come back as places in `raw`. The rules read the view's
   * match text, where a quote an escape wrote inside a value stays in it.
   * `knownOnly` is for a URL the vendor fetches: only a value already masked
   * goes back as its placeholder, no rule rewrites a link (ADR-0004).
   */
  #find(raw: string, view: DecodedView | undefined, escaped: boolean, pass: Pass, knownOnly = false): Found[] {
    const o = this.#options
    const s = view?.text ?? raw
    const forRules = view?.match ?? raw
    let low: string | undefined
    let lowRules: string | undefined
    const lower = (): string => (low ??= lowerASCII(s))
    const lowerRules = (): string => (lowRules ??= lowerASCII(forRules))
    // a cookie's value is one value however else it reads (a JWT in it, token=…): by its context first
    const cookies = !knownOnly && o.secrets ? cookieSpans(s, o.cookies, lower) : []
    let found: Found[] = !knownOnly && o.words && o.words.length > 0 ? wordSpans(s, o.words) : []
    if (!knownOnly) {
      // Proven private-key formats precede generic named values; phrases stay one secret, not individual words.
      if (o.secrets) found.push(...cryptoSpans(s, this.#room(pass)), ...mnemonicSpans(s))
      for (const r of rules) {
        if (r.cat === 'secret' ? !o.secrets : !o.personal) continue
        found.push(...ruleSpans(r, forRules, lowerRules, view))
      }
      // The grammar scanner needs actual quotes, not the rule view's escape stand-ins.
      if (o.secrets) found.push(...multilineSpans(s, escaped ? raw : undefined, view))
      if (o.personal) found.push(...phoneSpans(s))
    }
    if (o.secrets || o.personal) {
      const known = (): KnownSpan[] => this.#table.knownSpans(s, this.#covers)
      const spans = pass.preview ? known() : this.#memo.spans(pass.route, this.#fingerprint, s, known)
      for (const k of spans) found.push({ ...k, by: 'known' })
    }
    // Generic secret field rules must not learn an explicitly public private-key derivative as a new secret.
    // Explicit words, cookies and genuinely known values remain authoritative.
    found = found.filter((f) => f.by !== 'rule' || f.kind !== 'SECRET' || !publicWalletHex(s, f.start, f.end))
    if (cookies.length > 0) found = [...cookies, ...found.filter((f) => f.by === 'word' || !cookies.some((c) => overlaps(f, c)))]
    found = noNumbers(s, noIDs(s, found))
    if (view) found = inRaw(raw, view, found)
    return escaped ? inStrings(raw, found) : found
  }

  /** One derivation budget per masked string pass; the whole request shares it. */
  #room(pass: Pass): CryptoBudget {
    return (pass.budget ??= { left: CRYPTO_BUDGET })
  }

  /** Only complete numeric arrays of 64 parsed values receive expensive keypair validation. */
  #parsedArrays(raw: string, room: CryptoBudget): Array<{ start: number; end: number; canonical: string; bare: boolean }> {
    if (!raw.includes('[')) return []
    try { JSON.parse(raw) } catch (err) { if (err instanceof SyntaxError) return []; throw err }
    const out: Array<{ start: number; end: number; canonical: string; bare: boolean }> = []
    walkJSON(raw, (_path, _shown, _key, value, _segments, info) => {
      const text = value.trim()
      if (text.startsWith('[') && text.endsWith(']')) {
        let decoded: unknown
        try { decoded = JSON.parse(text) } catch (err) { if (!(err instanceof SyntaxError)) throw err }
        const canonical = canonicalKeypairValue(decoded, room)
        if (canonical !== undefined) out.push({ start: info.start + 1, end: info.end - 1, canonical, bare: false })
      }
      return value
    }, undefined, {
      arrayFn: (_path, _shown, _key, wire, _segments, info) => {
        const canonical = canonicalKeypair(wire, info, room)
        if (canonical !== undefined) out.push({ start: info.start, end: info.end, canonical, bare: true })
      },
    })
    return out
  }

  /** Reuse ordinary non-mask auditing without recursively revalidating an already canonical array. */
  #arrayPolicy(raw: string, canonical: string, pass: Pass): void {
    if (this.#allow.has(raw.toLowerCase()) || this.#allow.has(canonical.toLowerCase())) return
    if (raw.length > MAX_KEYPAIR_TEXT) throw new PrivateArrayTypeError('size')
    const before = pass.hits.length
    this.#mask(canonical, true, [], pass, false, true)
    const hit = pass.hits[before]
    if (hit && raw !== canonical) {
      pass.trueforms?.push([raw, hit.placeholder])
      if (hit.action === 'warn') pass.warned?.push([raw, hit.placeholder])
    }
  }

  /** The masked string, how many values went, and each change as an edit of `raw`. */
  #mask(raw: string, escaped: boolean, keep: readonly Range[], pass: Pass, knownOnly = false, canonicalArray = false): { text: string; n: number; edits: Edit[] } {
    const o = this.#options
    const none = { text: raw, n: 0, edits: [] }
    const shortestWord = o.words?.reduce((min, word) => Math.min(min, word.trim().length), Infinity) ?? Infinity
    if (raw.length < Math.min(3, shortestWord) || (!o.secrets && !o.personal && !(o.words && o.words.length > 0))) return none
    const view = escaped && raw.includes('\\') ? decodedView(raw) : undefined
    let found = this.#find(raw, view, escaped, pass, knownOnly)
    const arrays = o.secrets && !knownOnly && !canonicalArray ? this.#parsedArrays(raw, this.#room(pass)) : []
    const byStart = new Map(arrays.map((array) => [array.start, array]))
    if (arrays.length > 0) {
      found = found.filter((f) => f.by !== 'rule' || f.kind !== 'PRIVATE_KEY' || byStart.get(f.start)?.end !== f.end)
      found.push(...arrays.map((array): Found => ({ start: array.start, end: array.end, kind: 'PRIVATE_KEY', by: 'rule', bare: escaped && array.bare })))
    }
    const allowed = (f: Found, value: string): boolean => {
      if (this.#allow.has(value.toLowerCase())) return true
      const array = byStart.get(f.start)
      return array?.end === f.end && this.#allow.has(array.canonical.toLowerCase())
    }
    const fixed: Range[] = [...keep]
    if (this.#table.shapes > 0) {
      if (this.#options.egress) {
        for (const sp of this.#table.shapeSpans(raw)) {
          const kind = this.#table.shapeKind(sp.shape)
          if (kind !== undefined) found.push({ start: sp.start, end: sp.end, kind, by: 'known' })
        }
      } else {
        fixed.push(...this.#table.shapeSpans(raw))
      }
    }
    if (found.length === 0) return none
    // nothing inside a placeholder already there: masking again changes nothing.
    // A placeholder the model wrote back with a bracket dropped or in another
    // case is one of these too: its body is a `kind_hash`, which no rule reads,
    // so this is about keeping a value's mapping, not about a secret (ADR-0037).
    // The brackets may go as JSON escapes (`\u27e6`), so the decoded view is
    // read first and its places mapped back onto the text as it came.
    // A one-way body may hold a marker some other text wrote. One that names a
    // kind the gateway never writes cannot be trusted to be masking anything:
    // it is left unprotected, so a value sitting in its "kind" is found and
    // replaced like any other (docs/adr/0042).
    const ours = (kind: string): boolean => !this.#options.egress || KNOWN_KIND_SET.has(kind.toUpperCase())
    if (view !== undefined) {
      const seen = bodies(view.text)
      if (seen.length > 0) fixed.push(...inRaw(raw, view, seen.filter((b) => ours(b.kind)).map((b) => ({ ...b, by: 'known' as const }))))
      // the colon shape a text written before the `_` form quotes: masking its
      // hash again would nest a placeholder in a placeholder (ADR-0037)
      const stale = stalePlaceholders(view.text).filter((s) => KNOWN_KIND_SET.has(s.kind))
      if (stale.length > 0) fixed.push(...inRaw(raw, view, stale.map((s) => ({ ...s, by: 'known' as const }))))
    } else {
      if (hasPlaceholder(raw)) fixed.push(...bodies(raw).filter((b) => ours(b.kind)))
      const stale = stalePlaceholders(raw).filter((s) => KNOWN_KIND_SET.has(s.kind))
      if (stale.length > 0) fixed.push(...stale.map((s) => ({ ...s, by: 'known' as const })))
    }
    // Shape spans were added above, before the empty-finder early return:
    // a one-way store must not inherit a restorable made-up key just because
    // no ordinary finder matched it in this field (docs/adr/0042).
    if (fixed.length > 0) found = found.filter((f) => !fixed.some((r) => overlaps(f, r)))
    // Keep exact raw forms bounded like PEM values; pathological formatting must not fill the value or audit tables.
    if (found.some((f) => byStart.get(f.start)?.end === f.end &&
      (escaped ? unescaped(raw.slice(f.start, f.end)) : raw.slice(f.start, f.end)).length > MAX_KEYPAIR_TEXT &&
      !allowed(f, escaped ? unescaped(raw.slice(f.start, f.end)) : raw.slice(f.start, f.end)))) {
      throw new PrivateArrayTypeError('size')
    }
    // A string placeholder cannot preserve a bare array's type on restoration; never silently leak or coerce it.
    if (found.some((f) => f.bare === true && f.kind === 'PRIVATE_KEY' && raw[f.start] === '[' && raw[f.end - 1] === ']' && o.actions?.[f.kind] === undefined &&
      !allowed(f, escaped ? unescaped(raw.slice(f.start, f.end)) : raw.slice(f.start, f.end)))) {
      throw new PrivateArrayTypeError()
    }
    // the first to start, and of those the longest, wins where they overlap;
    // of two the same, the one found first (a key in API_KEY=… is an API_KEY)
    found.sort((a, b) => a.start - b.start || b.end - a.end)
    const out: string[] = []
    const edits: Edit[] = []
    let last = 0
    let next = 0
    let n = 0
    // the string as it went, but with a warned value as its placeholder too: the context is cut from it
    const context = pass.at !== undefined
    const safe: string[] = []
    let safeLen = 0
    let safeLast = 0
    const marks: Array<{ hit: Hit; at: number; len: number }> = []
    // Protected bytes belong only to the wire copy, never to audit context.
    const protectedRanges = context ? [...keep].sort((a, b) => a.start - b.start) : []
    let protectedAt = 0
    const auditSlice = (start: number, end: number): string => {
      if (protectedRanges.length === 0) return raw.slice(start, end)
      const pieces: string[] = []
      let from = start
      while (protectedAt < protectedRanges.length) {
        const r = protectedRanges[protectedAt] as Range
        if (r.end <= from) {
          protectedAt++
          continue
        }
        if (r.start >= end) break
        pieces.push(raw.slice(from, Math.max(from, r.start)), '…')
        from = Math.min(end, Math.max(from, r.end))
        if (r.end > end) break
        protectedAt++
      }
      pieces.push(raw.slice(from, end))
      return pieces.join('')
    }
    const mark = (hit: Hit, start: number, end: number, shown: string): void => {
      if (!context && pass.shown === undefined) return
      const piece = auditSlice(safeLast, start)
      safe.push(piece, shown)
      marks.push({ hit, at: safeLen + piece.length, len: shown.length })
      safeLen += piece.length + shown.length
      safeLast = end
    }
    for (const f of found) {
      if (f.start < next) continue
      next = f.end
      const written = raw.slice(f.start, f.end)
      const v = escaped ? unescaped(written) : written
      if (allowed(f, v)) continue
      const action = o.actions?.[f.kind]
      const h = hint(f.kind, v, PERSONAL_KINDS.has(f.kind))
      if (action !== undefined) {
        const tag = tagOf(this.#key, f.kind, v)
        const hit: Hit = { placeholder: tag, kind: f.kind, by: f.by, head: f.head ?? h.head, ...(h.tail ? { tail: h.tail } : {}), len: h.len, action }
        pass.hits.push(hit)
        pass.trueforms?.push([v, tag])
        mark(hit, f.start, f.end, tag)
        if (action === 'warn' && pass.warned) pass.warned.push([written, tag])
        // a preview never shows a value: it has the placeholder there still
        if (!pass.preview) continue
      }
      const p = action === undefined ? this.#standIn(f.kind, v, pass.preview) : { text: tagOf(this.#key, f.kind, v), id: '' }
      const text = f.bare ? `"${p.text}"` : p.text
      out.push(raw.slice(last, f.start), text)
      edits.push({ start: f.start, end: f.end, text })
      if (action === undefined) {
        const hit: Hit = { placeholder: p.id, kind: f.kind, by: f.by, head: f.head ?? h.head, ...(h.tail ? { tail: h.tail } : {}), len: h.len }
        pass.hits.push(hit)
        pass.trueforms?.push([v, p.id])
        if (o.shape) {
          const [name, key] = splitName(v)
          if (name !== '') pass.trueforms?.push([key, p.id])
        }
        mark(hit, f.start, f.end, text)
      }
      last = f.end
      n++
    }
    if (marks.length > 0) {
      safe.push(auditSlice(safeLast, raw.length))
      const all = safe.join('')
      if (pass.shown !== undefined) pass.shown = all
      if (context) {
        for (const m of marks) {
          m.hit.before = clip(all.slice(Math.max(0, m.at - CONTEXT_CHARS * 4), m.at), CONTEXT_CHARS, true)
          m.hit.after = clip(all.slice(m.at + m.len, m.at + m.len + CONTEXT_CHARS * 4), CONTEXT_CHARS, false)
          if (pass.at) m.hit.at = pass.at
        }
      }
    }
    if (n === 0) return none
    out.push(raw.slice(last))
    return { text: out.join(''), n, edits }
  }

  /**
   * Masks the strings of a request body going to `route` (its host). Null
   * when the body is not JSON or not a model request: the gateway sends those
   * as they are. Ids, names and kinds, the request's own definitions (but
   * their descriptions), the tool definitions and `<env>` blocks where
   * protected (docs/adr/0004) are left.
   */
  maskJSON(body: string, route = ''): MaskResult | null {
    let doc: unknown
    try {
      doc = JSON.parse(body)
    } catch {
      return null
    }
    // Last-wins JSON.parse metadata cannot safely describe duplicate literal
    // members, even when a later member hides the earlier model-request shape
    // or, in a message body, the role or the content that made it one.
    const memberShape =
      isObject(doc) &&
      (MODEL_ROOT_KEYS.some((key) => Object.hasOwn(doc, key)) || (Object.hasOwn(doc, 'role') && Object.hasOwn(doc, 'content')))
    if (memberShape) {
      if (walkJSON(body, (_path, _shown, _key, value) => value, undefined, { rejectDuplicateKeys: true }) === null) {
        throw new Error('request body is JSON but could not be walked')
      }
    }
    if (!isModelRequest(doc)) return null
    const args = argPaths(doc)
    const defs = definitions(doc)
    const { protectTools, protectEnvBlock } = this.#options
    const pass: Pass = { route, preview: false, hits: [], warned: [], trueforms: [] }
    let n = 0
    /**
     * A key that reads as a value is masked as one, and recorded as one; the
     * ones the request's own structure needs go as they are, so masking a key
     * never leaves the vendor a body it cannot read (docs/adr/0029).
     */
    const keyFn = (path: string, shown: string, name: string, segments: readonly string[]): { text?: string; shown?: string } | undefined => {
      if (!this.#options.maskKeys) return undefined
      if (protectTools && under([...segments, name], TOOL_ROOTS)) return undefined
      if (keepKey(segments, name, args, defs)) return undefined
      const r = this.maskKey(name, route, pass.trueforms, this.#room(pass))
      if (r.hits.length > 0) {
        const at: Place = { ...placeOf(doc, path, [...segments, name]), path: shown === '' ? r.shown : `${shown}.${r.shown}` }
        for (const h of r.hits) pass.hits.push({ ...h, at })
        pass.warned?.push(...r.warned ?? [])
      }
      // A key masked is a place masked, as the record counts them.
      n += r.n
      return r.text === name && r.shown === name ? undefined : { text: r.text, shown: r.shown }
    }
    const arrayFn = (_path: string, shown: string, _key: string, raw: string, segments: readonly string[], info: ArrayInfo): void => {
      // Verified keypairs are refused wherever a bare array would change type,
      // not only under tool arguments (docs/adr/0041).
      if (!this.#options.secrets || under(segments, defs) || (protectTools && under(segments, TOOL_ROOTS))) return
      const canonical = canonicalKeypair(raw, info, this.#room(pass))
      if (canonical === undefined) return
      if (this.#options.context) pass.at = placeOf(doc, shown, segments)
      this.#arrayPolicy(raw, canonical, pass)
    }
    const out = walkJSON(
      body,
      (_path, shown, key, s, segments) => {
        if (protectTools && under(segments, TOOL_ROOTS)) return s
        if (this.#options.context) pass.at = placeOf(doc, shown, segments)
        if (URL_KEYS.has(key) && !under(segments, args) && !under(segments, defs)) {
          // a value already masked must not go back in the clear inside a link (ADR-0004);
          // a signed URL goes whole, and no rule rewrites a link the vendor must fetch
          if (s.startsWith('data:') || isSignedURL(s)) return s
          const r = this.#mask(s, asJSON(key, ''), [], pass, true)
          n += r.n
          return r.edits
        }
        if (keepIn(segments, key, s, args, defs)) return s
        const protect = protectEnvBlock && hostEnvPath(segments, doc) ? envBlockRanges(s) : []
        const r = this.#mask(s, asJSON(key, ''), protect, pass)
        n += r.n
        // spliced into the literal as written, so what is not masked keeps its escapes
        return r.edits
      },
      keyFn,
      { arrayFn },
    )
    // JSON.parse took it, so the walker must too: anything else is our bug
    if (out === null) throw new Error('request body is JSON but could not be walked')
    const model = typeof doc.model === 'string' ? doc.model : undefined
    const r: MaskResult = { text: out, n, hits: pass.hits }
    if (model !== undefined) r.model = model
    if (pass.warned && pass.warned.length > 0) r.warned = pass.warned
    if (pass.trueforms?.length) {
      const unique = new Map<string, string>(pass.trueforms)
      r.trueforms = [...unique]
    }
    return r
  }
}
