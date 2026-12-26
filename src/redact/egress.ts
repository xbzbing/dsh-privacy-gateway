import { walkJSON } from './json.ts'
import { isVerifiedKeypair, Masker, placeOf, PrivateArrayTypeError, type Hit, type MaskResult } from './mask.ts'
import { CRYPTO_BUDGET, type CryptoBudget } from './crypto.ts'

/**
 * A request body on its way to a store this machine does not own (docs/adr/0042).
 *
 * The model path masks the final body of a model call and keeps the reply
 * restorable; an egress body is one-way. Everything the finders recognise goes
 * as an EGRESS_REDACTED marker, nothing is remembered, and placeholders the
 * model path already wrote are moved into that namespace so the reply restorer
 * cannot turn a stored marker back into its value later.
 */

/**
 * The keys that are part of the OpenViking session protocol, not content
 * (packages in `@openviking/dsh-memory-plugin`, `shared/flow/capture.mjs:104`).
 *
 * A key is kept only together with a value that reads as that slot; a secret
 * under one of these names is still masked. The list is deliberately the exact
 * key names of the protocol rather than a `*_id` suffix: `credential_id`, a
 * user-defined key, keeps no exemption (docs/adr/0042).
 */
const PROTOCOL_IDS = ['id', 'tool_id', 'call_id', 'tool_use_id', 'turn_id', 'session_id', 'peer_id', 'actor_peer_id', 'source_message_ids', 'created_at', 'updated_at']

/** A protocol identifier: an id, a timestamp or a peer key. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/
/** A role or part type: a lower-case schema name. */
const TYPE_NAME = /^[a-z][a-z0-9_-]{0,23}$/
/** A memory or status kind: a lower-case schema name. */
const KIND_NAME = /^[a-z][a-z0-9_-]{0,31}$/
/** A `viking://` or any other scheme URI the server has to open. */
const STORE_URI = /^[a-z][a-z0-9+.-]{0,15}:\/\/[^\s"'\\]{0,500}$/

/** The value `value` under `key` is the protocol's, not content, and goes as it is. */
export function keepsProtocolValue(key: string, value: string): boolean {
  if (value === '' || value.length > 512) return false
  switch (key) {
    case 'role':
    case 'type':
      return TYPE_NAME.test(value)
    case 'message_kind':
    case 'tool_status':
    case 'context_type':
    case 'memory_type':
      return KIND_NAME.test(value)
    case 'uri':
    case 'tool_uri':
    case 'skill_uri':
    case 'target_uri':
    case 'resource_uri':
      return STORE_URI.test(value)
    default:
      return PROTOCOL_IDS.includes(key) && IDENTIFIER.test(value)
  }
}

/**
 * Masks one whole egress body: every string value and every key, byte for byte
 * elsewhere, and `null` when `body` is not one JSON value (the caller decides
 * what a body it cannot read may do).
 *
 * Structure the store needs is kept by `keepsProtocolValue`; everything else,
 * including numbers written as strings and tool input/output, goes through the
 * same finders the model path uses. There is no `allow`, no warn or block
 * action and no made-up key here: an egress request either has its values
 * replaced or is not sent (docs/adr/0005, 0042).
 */
export function maskEgressJSON(masker: Masker, body: string, route = '', budget: CryptoBudget = { left: CRYPTO_BUDGET }): MaskResult | null {
  // A byte order mark is legal UTF-8 and no part of the JSON value: read the
  // value without it and put it back on the way out, so a body a store would
  // have accepted is not mistaken for one that is not JSON (docs/adr/0042).
  const bom = body.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = bom === '' ? body : body.slice(1)
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return null
  }
  const hits: Hit[] = []
  // what was replaced, so a record's hints can be projected again without the
  // value: the audit projection gets the same forms the model path gives it
  const trueforms: Array<[string, string]> = []
  let n = 0
  let out: string | null
  try {
    out = walkJSON(
      text,
      (path, shown, key, value, segments) => {
        // A model placeholder inside a protocol slot or a key is renamed first:
        // leaving it would let the reply restorer put its value back later
        // (docs/adr/0042).
        const adopted = masker.adoptEgress(value)
        // the record names the place by its masked keys: a value written as a
        // key must not come back through the path a record keeps (docs/adr/0008)
        const at = { ...placeOf(doc, path, segments), path: shown }
        const r = masker.maskText(adopted, false, [], at, trueforms, budget)
        n += r.n
        hits.push(...r.hits)
        // A protocol slot keeps its value only where the gateway has nothing to
        // say about it. A finder hit or a known value outranks the shape rule,
        // which is what keeps a credential out of a slot the store calls an id,
        // a status or a URI (docs/adr/0042).
        if (r.n === 0 && keepsProtocolValue(key, adopted)) return adopted
        return r.text
      },
      (path, shown, name, segments) => {
        const adopted = masker.adoptEgress(name)
        const r = masker.maskKey(adopted, route, trueforms, budget)
        // a key nothing masks still has to go as the adopted text: a model
        // placeholder left in it would stay restorable (docs/adr/0042)
        if (r.n === 0 && r.hits.length === 0) return adopted === name ? undefined : { text: adopted }
        n += r.n
        const at = { ...placeOf(doc, path, segments), path: shown === '' ? r.shown : `${shown}.${r.shown}` }
        for (const h of r.hits) hits.push({ ...h, at })
        return { text: r.text, shown: r.shown }
      },
      {
        rejectDuplicateKeys: true,
        // A verified keypair written as bare numbers cannot be replaced without
        // changing the array into a string, and a store has no use for one: the
        // request is not sent, as on the model path (docs/adr/0041, 0042).
        arrayFn: (_path, _shown, _key, raw, _segments, info) => {
          if (!isVerifiedKeypair(raw, info, budget)) return
          throw new PrivateArrayTypeError()
        },
      },
    )
  } catch (err) {
    // `walkJSON` parses what `JSON.parse` accepted above: a walk that still
    // fails is an ambiguous literal, and an ambiguous body is not sent.
    if (err instanceof SyntaxError) return null
    throw err
  }
  // JSON.parse accepted it, so a walk that finds no value is this walk's own
  // limit: the body is not one this gateway may certify as masked (docs/adr/0005)
  if (out === null) throw new Error('an egress body is one JSON value but could not be walked')
  const result: MaskResult = { text: bom + out, n, hits, ...(trueforms.length > 0 ? { trueforms } : {}) }
  return result
}
