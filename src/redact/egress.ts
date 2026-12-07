import { walkJSON } from './json.ts'
import { Masker, placeOf, type Hit, type MaskResult } from './mask.ts'
import { bodies, EGRESS_NAMESPACE, NAMESPACE } from './placeholder.ts'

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
 * `text` with every marker the model path wrote moved into the egress
 * namespace: the kind and hash stay, so two places still say they held the
 * same value, but the reply restorer no longer matches it (docs/adr/0042).
 */
export function adoptEgressNamespace(text: string): string {
  const found = bodies(text).filter((f) => f.namespace === NAMESPACE)
  if (found.length === 0) return text
  let out = text
  // from the end: an earlier replacement then leaves this one's offsets alone.
  for (let i = found.length - 1; i >= 0; i--) {
    const f = found[i] as { start: number; end: number }
    const span = out.slice(f.start, f.end)
    const at = span.toUpperCase().indexOf(NAMESPACE)
    if (at < 0) continue
    out = `${out.slice(0, f.start + at)}${EGRESS_NAMESPACE}${out.slice(f.start + at + NAMESPACE.length)}`
  }
  return out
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
export function maskEgressJSON(masker: Masker, body: string, route = ''): MaskResult | null {
  let doc: unknown
  try {
    doc = JSON.parse(body)
  } catch {
    return null
  }
  const hits: Hit[] = []
  let n = 0
  let out: string | null
  try {
    out = walkJSON(
      body,
      (path, shown, key, value, segments) => {
        // A model placeholder inside a protocol slot or a key is renamed before
        // anything else: leaving it would let the reply restorer put its value
        // back later (docs/adr/0042).
        const adopted = adoptEgressNamespace(value)
        if (keepsProtocolValue(key, adopted)) return adopted
        // the record names the place by its masked keys: a value written as a
        // key must not come back through the path a record keeps (docs/adr/0008)
        const at = { ...placeOf(doc, path, segments), path: shown }
        const r = masker.maskText(adopted, false, [], at)
        n += r.n
        hits.push(...r.hits)
        return r.text
      },
      (path, shown, name, segments) => {
        const adopted = adoptEgressNamespace(name)
        const r = masker.maskKey(adopted, route)
        // a key nothing masks still has to go as the adopted text: a model
        // placeholder left in it would stay restorable (docs/adr/0042)
        if (r.n === 0 && r.hits.length === 0) return adopted === name ? undefined : { text: adopted }
        n += r.n
        const at = { ...placeOf(doc, path, segments), path: shown === '' ? r.shown : `${shown}.${r.shown}` }
        for (const h of r.hits) hits.push({ ...h, at })
        return { text: r.text, shown: r.shown }
      },
      { rejectDuplicateKeys: true },
    )
  } catch (err) {
    // `walkJSON` parses what `JSON.parse` accepted above: a walk that still
    // fails is an ambiguous literal, and an ambiguous body is not sent.
    if (err instanceof SyntaxError) return null
    throw err
  }
  if (out === null) return null
  const result: MaskResult = { text: out, n, hits }
  return result
}
