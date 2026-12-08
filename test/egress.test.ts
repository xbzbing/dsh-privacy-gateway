import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { deflateSync, gzipSync } from 'node:zlib'
import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici'

import { defaults, normalizeEgressHost, resolveConfig } from '../src/config.ts'
import { canonicalHost } from '../src/egress/host.ts'
import { BodyTooLarge, BufferedRequest } from '../src/transport/request.ts'
import { MaskingDispatcher, decodeBody, installGateway, type EgressOptions, type EgressSnapshot } from '../src/dispatcher.ts'
import { PrivacyEngine } from '../src/engine.ts'
import { keepsProtocolValue, maskEgressJSON } from '../src/redact/egress.ts'
import { ValueTable } from '../src/redact/known.ts'
import { Masker } from '../src/redact/mask.ts'
import { Restorer } from '../src/redact/restore.ts'

const KEY = 'sk-' + 'proj-EgressABCDEFGH1234ijklMNOP56'
const PASSWORD = 'hunter2hunter2qwerty'
const EGRESS_MARK = /⟦EGRESS_REDACTED:/
const DSH_MARK = /⟦DSH_REDACTED:/

/** A real ed25519 keypair as the 64 numbers a wallet export holds. */
const SEED = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1))
const KEYPAIR = ((): number[] => {
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), SEED]), type: 'pkcs8', format: 'der' })
  return [...SEED, ...createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32)]
})()

const masker = () => new Masker(randomBytes(32), new ValueTable(200), {
  secrets: true,
  protectTools: false,
  protectEnvBlock: false,
  maskKeys: true,
  context: true,
  egress: true,
})

/** The egress path as one request reads it, for a gateway under test. */
function rules(hosts: readonly string[], over: Partial<EgressSnapshot> = {}): EgressOptions {
  return { snapshot: () => ({ active: true, hosts, maxBytes: 1024 * 1024, nonJson: 'block', ...over }) }
}

test('an egress body is masked whatever its root looks like, and the protocol is kept', () => {
  const batch = JSON.stringify({
    messages: [{ role: 'user', parts: [{ type: 'text', text: `deploy with ${KEY}` }] }],
    events: [{ type: 'turn/start', data: { credential: KEY } }],
  })
  const m = masker()
  const out = maskEgressJSON(m, batch)
  assert.ok(out)
  assert.ok(out.n >= 2)
  assert.ok(!out.text.includes(KEY))
  assert.match(out.text, EGRESS_MARK)
  const wire = JSON.parse(out.text)
  assert.equal(wire.messages[0].role, 'user')
  assert.equal(wire.messages[0].parts[0].type, 'text')
  assert.equal(wire.events[0].type, 'turn/start')

  // the single-message fallback is not a model shape: it is still an egress body
  const single = JSON.stringify({ role: 'user', parts: [{ type: 'tool', tool_id: 'tool_1', tool_input: { command: `export TOKEN=${KEY}` }, tool_output: KEY }] })
  const one = maskEgressJSON(masker(), single)
  assert.ok(one)
  assert.ok(!one.text.includes(KEY))
  const part = JSON.parse(one.text).parts[0]
  assert.equal(part.type, 'tool')
  assert.equal(part.tool_id, 'tool_1', 'a protocol id survives; content does not')

  // a recall query is content, not a protocol slot
  const query = JSON.stringify({ query: `what did I decide about ${KEY}`, limit: 5, target_uri: 'viking://~/memories' })
  const search = maskEgressJSON(masker(), query)
  assert.ok(search)
  assert.ok(!search.text.includes(KEY))
  const wireQuery = JSON.parse(search.text)
  assert.equal(wireQuery.target_uri, 'viking://~/memories')
  assert.equal(wireQuery.limit, 5)
})

test('a body with nothing to mask goes byte for byte, numbers included', () => {
  const body = JSON.stringify({ auto_commit_policy: { pending_token_threshold: 100000, idle_timeout_seconds: 0 }, keep_recent_count: 0 })
  const out = maskEgressJSON(masker(), body)
  assert.ok(out)
  assert.equal(out.n, 0)
  assert.equal(out.text, body)
})

test('a byte order mark does not make a JSON body unreadable', () => {
  const body = '\uFEFF' + JSON.stringify({ query: `token ${KEY}` })
  const out = maskEgressJSON(masker(), body)
  assert.ok(out)
  assert.ok(out.text.startsWith('\uFEFF'))
  assert.ok(!out.text.includes(KEY))
})

test('a secret used as a key and a secret under a business key are both masked', () => {
  const body = JSON.stringify({ [KEY]: 'plain', credential_id: KEY, note: 'plain' })
  const out = maskEgressJSON(masker(), body)
  assert.ok(out)
  assert.ok(!out.text.includes(KEY))
  assert.equal(out.n, 2)
})

test('the protocol slots are exact, so a credential id is not one', () => {
  assert.equal(keepsProtocolValue('role', 'user'), true)
  assert.equal(keepsProtocolValue('type', 'text'), true)
  assert.equal(keepsProtocolValue('tool_id', 'tool_1'), true)
  assert.equal(keepsProtocolValue('source_message_ids', 'msg_abc123'), true)
  assert.equal(keepsProtocolValue('uri', 'viking://resources/doc.md'), true)
  assert.equal(keepsProtocolValue('credential_id', KEY), false)
  assert.equal(keepsProtocolValue('type', KEY), false)
  assert.equal(keepsProtocolValue('role', '超级管理员'), false)
})

test('a value a finder knows outranks a protocol slot, whatever slot it landed in', () => {
  // a JWT reads as an identifier, so the id slot alone would keep it
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
  const out = maskEgressJSON(masker(), JSON.stringify({ id: jwt, target_uri: `https://store.example/v1?access_token=${KEY}` }))
  assert.ok(out)
  assert.ok(out.n >= 2)
  assert.ok(!out.text.includes(jwt))
  assert.ok(!out.text.includes(KEY))
  // the protocol's own values still go as they are
  const kept = maskEgressJSON(masker(), JSON.stringify({ role: 'user', type: 'text', id: 'session_1', target_uri: 'viking://~/memories' }))
  assert.ok(kept)
  assert.equal(kept.n, 0)
  assert.equal(JSON.parse(kept.text).target_uri, 'viking://~/memories')
})

test('a value the table already knows is masked even under a protocol key', () => {
  const table = new ValueTable(200)
  const key = randomBytes(32)
  const options = { secrets: true, protectTools: false, protectEnvBlock: false }
  const model = new Masker(key, table, options)
  assert.ok(model.maskText(`password=${PASSWORD}`).n > 0)
  const out = maskEgressJSON(new Masker(key, table, { ...options, egress: true }), JSON.stringify({ role: PASSWORD, message_kind: PASSWORD }))
  assert.ok(out)
  assert.ok(out.n >= 2)
  assert.ok(!out.text.includes(PASSWORD))
})

test('a verified keypair written as numbers is refused, as on the model path', () => {
  const body = JSON.stringify({ role: 'user', parts: [{ type: 'tool', tool_output: { keypair: KEYPAIR } }] })
  assert.throws(() => maskEgressJSON(masker(), body), /private key arrays/)
})

test('a made-up key in an egress body is masked, not copied to the store', () => {
  const key = randomBytes(32)
  const table = new ValueTable(200)
  const options = { secrets: true, protectTools: false, protectEnvBlock: false }
  const pseudo = new Masker(key, table, { ...options, shape: true }).maskText(KEY).text
  assert.ok(pseudo !== KEY && table.shapes > 0)
  const out = maskEgressJSON(new Masker(key, table, { ...options, egress: true }), JSON.stringify({ query: `earlier ${pseudo}` }))
  assert.ok(out)
  assert.ok(!out.text.includes(pseudo), 'the store got the made-up key')
  assert.match(out.text, EGRESS_MARK)
  // and what it did get is not something this process puts a value back from
  assert.ok(!new Restorer(table).restoreText(out.text).includes(KEY))
})

test('a model placeholder already in the text moves to the egress namespace', () => {
  const body = JSON.stringify({ role: 'user', parts: [{ type: 'text', text: 'earlier: ⟦DSH_REDACTED:API_KEY_abcdefgh⟧' }] })
  const out = maskEgressJSON(masker(), body)
  assert.ok(out)
  assert.match(out.text, EGRESS_MARK)
  assert.doesNotMatch(out.text, DSH_MARK)
  assert.ok(!out.text.includes(KEY))
})

test('an ambiguous body is not read and a body that is not JSON is reported', () => {
  const ambiguous = `{"role":"user","parts":[{"type":"text","text":"${KEY}"}],"parts":[{"type":"text","text":"plain"}]}`
  assert.throws(() => maskEgressJSON(masker(), ambiguous), /duplicate/i)
  assert.equal(maskEgressJSON(masker(), 'role=user'), null)
  assert.equal(maskEgressJSON(masker(), ''), null)
})

test('an egress marker can never be put back, not even once the value is known again', () => {
  const table = new ValueTable(200)
  // one key for both halves: the egress marker then carries exactly the hash the
  // model placeholder of the same value does, which is the case that matters
  const shared = Buffer.alloc(32, 9)
  const egress = new Masker(shared, table, { secrets: true, protectTools: false, protectEnvBlock: false, egress: true })
  const out = maskEgressJSON(egress, JSON.stringify({ query: KEY }))
  assert.ok(out && out.n === 1)
  const marker = (JSON.parse(out.text) as { query: string }).query
  assert.match(marker, EGRESS_MARK)
  // nothing is remembered by the one-way half
  assert.equal(table.size, 0)
  const restorer = new Restorer(table)
  assert.equal(restorer.restoreText(marker), marker)
  // the model path meets the same value and remembers it: the egress marker still
  // stays, because the restorer only puts back its own namespace (docs/adr/0042)
  const model = new Masker(shared, table, { secrets: true, protectTools: false, protectEnvBlock: false })
  const own = model.maskText(KEY).text
  assert.ok(table.size > 0)
  assert.equal(restorer.restoreText(marker), marker)
  // the model's own placeholder of the same value is still restored
  assert.equal(restorer.restoreText(own), KEY)
  // the model masker leaves an egress marker alone too: it is already a marker
  assert.equal(model.maskText(marker).text, marker)
  // the two namespaces never share a head: editing a stored marker to the model
  // namespace names nothing the table holds (docs/adr/0042)
  const renamed = marker.replace('EGRESS_REDACTED', 'DSH_REDACTED')
  assert.notEqual(renamed, own)
  assert.equal(restorer.restoreText(renamed), renamed)
})

test('the engine records an egress request by target and never by value', () => {
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  const out = engine.maskEgress(JSON.stringify({ query: `token ${KEY}` }), { host: 'db.example:8008', path: '/api/v1/search/search' })
  assert.ok(out)
  assert.ok(!out.text.includes(KEY))
  const recent = engine.records.recent()
  assert.equal(recent.length, 1)
  assert.equal(recent[0]?.what, 'egress')
  assert.equal(recent[0]?.host, 'db.example:8008')
  assert.ok(!JSON.stringify(recent).includes(KEY))
})

interface Seen {
  method: string
  url: string
  body: string
  headers: Record<string, unknown>
}

/** A local origin that records each request and answers JSON. */
async function origin() {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8'), headers: { ...req.headers } })
      res.setHeader('content-type', 'application/json')
      res.end('{"status":"ok","result":{}}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { seen, base: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('the dispatcher masks every egress route a memory plugin uses, before any model bypass', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  const warnings: unknown[][] = []
  const egress = [`127.0.0.1:${(new URL(base).port)}`]
  // `skip` true is the llm/stream layer and a turned-off model path at once: egress must not follow it
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    skip: () => true,
    egress: rules(egress),
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  })
  try {
    const post = (path: string, body: string, type = 'application/json') => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': type }, body }).then((r) => r.text())

    await post('/api/v1/sessions/dsh-1/messages/batch', JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: `key ${KEY}` }] }] }))
    await post('/api/v1/sessions/dsh-1/messages', JSON.stringify({ role: 'user', parts: [{ type: 'text', text: `password=${PASSWORD}` }] }))
    await post('/api/v1/search/search', JSON.stringify({ query: KEY, target_uri: 'viking://~/memories' }))
    const patch = await fetch(`${base}/api/v1/sessions/dsh-1/config`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ auto_commit_policy: { pending_token_threshold: 100000 } }) })
    assert.equal(patch.status, 200)

    assert.equal(seen.length, 4)
    for (const s of seen) {
      assert.ok(!s.body.includes(KEY), `${s.url} carried the key`)
      assert.ok(!s.body.includes(PASSWORD), `${s.url} carried the password`)
    }
    const batch = JSON.parse(seen[0]?.body ?? '{}') as { messages: Array<{ role: string; parts: Array<{ type: string; text: string }> }> }
    assert.equal(batch.messages[0]?.role, 'user')
    assert.equal(batch.messages[0]?.parts[0]?.type, 'text')
    assert.match(batch.messages[0]?.parts[0]?.text ?? '', EGRESS_MARK)
    // a non-model body is the case the model path never masked; here it is masked
    const single = JSON.parse(seen[1]?.body ?? '{}') as { role: string; parts: Array<{ type: string; text: string }> }
    assert.equal(single.role, 'user')
    assert.match(single.parts[0]?.text ?? '', EGRESS_MARK)
    assert.equal(JSON.parse(seen[3]?.body ?? '{}').auto_commit_policy.pending_token_threshold, 100000)

    // a body this path cannot read is not sent
    await assert.rejects(post('/api/v1/sessions/dsh-1/messages', 'role=user', 'text/plain'), (err: unknown) => {
      assert.ok(err instanceof Error && err.cause instanceof Error && 'code' in err.cause)
      assert.equal((err.cause as { code: string }).code, 'DSH_PRIVACY_GATEWAY_EGRESS')
      return true
    })
    assert.equal(seen.length, 4)
    assert.ok(!JSON.stringify(warnings).includes(KEY))
    assert.ok(!JSON.stringify(warnings).includes(PASSWORD))
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('an egress body past the size limit is refused before it is read in full', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    egress: rules([`127.0.0.1:${(new URL(base).port)}`], { maxBytes: 1024 }),
  })
  try {
    const big = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'x'.repeat(4096) }] }] })
    await assert.rejects(fetch(`${base}/api/v1/sessions/dsh-1/messages/batch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }), (err: unknown) => {
      assert.ok(err instanceof Error && err.cause instanceof Error && 'code' in err.cause)
      assert.equal((err.cause as { code: string }).code, 'DSH_PRIVACY_GATEWAY_EGRESS')
      return true
    })
    assert.equal(seen.length, 0)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('the egress path is off when no host matches, and egressNonJson pass sends and says so once', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  const warnings: unknown[][] = []
  // the entry and the policy are read per request, as the page's live fields are
  let host = 'other.example'
  const settings = { nonJson: 'pass' as 'block' | 'pass' }
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    egress: { snapshot: () => ({ active: true, hosts: [host], maxBytes: 1024 * 1024, nonJson: settings.nonJson }) },
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  })
  try {
    const port = new URL(base).port
    const url = `${base}/api/v1/sessions/dsh-1/messages`
    // no match: the single message keeps its old model-path behavior (not a model shape, so untouched)
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'user', parts: [{ type: 'text', text: KEY }] }) })
    assert.ok(seen[0]?.body.includes(KEY))
    // match with pass: sent as it is, warned once for that host
    host = `127.0.0.1:${port}`
    await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'role=user' })
    await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'role=user' })
    assert.equal(seen.length, 3)
    assert.equal(seen[1]?.body, 'role=user')
    const said = warnings.filter((w) => String(w[0]).includes('egressNonJson'))
    assert.equal(said.length, 1)
    assert.ok(!JSON.stringify(warnings).includes(KEY))
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('a protocol slot and a key that hold a model placeholder are renamed too', () => {
  const model = '⟦DSH_REDACTED:API_KEY_abcdefgh⟧'
  const body = JSON.stringify({ [model]: 'v', target_uri: `viking://resources/${model}`, note: model })
  const out = maskEgressJSON(masker(), body)
  assert.ok(out)
  assert.doesNotMatch(out.text, DSH_MARK)
  const wire = JSON.parse(out.text) as Record<string, unknown>
  const key = Object.keys(wire)[0] as string
  // the kind survives, so two places still say they held the same value
  assert.match(key, /^⟦EGRESS_REDACTED:API_KEY_[a-z2-7]{8}⟧$/)
  // the head is derived, so the stored marker names nothing the table holds
  assert.notEqual(key, '⟦EGRESS_REDACTED:API_KEY_abcdefgh⟧')
  // and the same value reads the same everywhere in one body
  assert.equal(String(wire.note), key)
  assert.equal(String(wire.target_uri), `viking://resources/${key}`)
})

test('a decompression limit stops inside zlib, and a limit is not a wrong wrapper', () => {
  const big = Buffer.alloc(16 * 1024 * 1024, 0x61)
  const gz = gzipSync(big, { level: 9 })
  assert.ok(gz.length < 64 * 1024)
  assert.throws(() => decodeBody(gz, ['gzip'], 1024), (err: unknown) => {
    assert.ok(err instanceof BodyTooLarge)
    return true
  })
  // deflate is tried zlib-wrapped first: a limit must not make it retry raw
  const deflated = deflateSync(big)
  assert.throws(() => decodeBody(deflated, ['deflate'], 1024), (err: unknown) => {
    assert.ok(err instanceof BodyTooLarge)
    return true
  })
})

test('egress hosts are normalized, so a pasted URL still names its target', () => {
  assert.equal(normalizeEgressHost(' https://Memory.Example:443/api '), 'memory.example')
  assert.equal(normalizeEgressHost('http://memory.example:80'), 'memory.example')
  assert.equal(normalizeEgressHost('memory.example:8008'), 'memory.example:8008')
  assert.equal(normalizeEgressHost('memory.example/path?x=1'), 'memory.example')
  assert.equal(normalizeEgressHost('   '), '')
  assert.equal(normalizeEgressHost('memory.example.'), 'memory.example')
  assert.equal(normalizeEgressHost('user:pw@memory.example'), 'memory.example')
  assert.equal(normalizeEgressHost('[::1]:8008'), '[::1]:8008')
  assert.equal(normalizeEgressHost('[::1]:443'), '[::1]')
  assert.equal(normalizeEgressHost('memory.example:08080'), 'memory.example:8080')
})

test('a host a request names reads the same as the entry that lists it', () => {
  // the request side comes from `URL`, which keeps a trailing dot, punycodes an
  // international name, compresses a long IPv6 and normalises a port
  const fromURL = (u: string): string => canonicalHost(new URL(u).host)?.host ?? ''
  assert.equal(fromURL('http://memory.example./x'), normalizeEgressHost('memory.example'))
  assert.equal(fromURL('http://münchen.example/x'), normalizeEgressHost('münchen.example'))
  assert.equal(fromURL('http://münchen.example/x'), 'xn--mnchen-3ya.example')
  assert.equal(fromURL('http://[0:0:0:0:0:0:0:1]:8080/x'), normalizeEgressHost('[::1]:8080'))
  assert.equal(fromURL('http://memory.example:08080/x'), normalizeEgressHost('memory.example:8080'))
})

test('egressPersonal masks its values in the record too', () => {
  const email = 'alice.smith@acme-corp.io'
  const engine = new PrivacyEngine(randomBytes(32), { ...defaults, egressPersonal: true })
  const body = JSON.stringify({ [email]: { note: `token ${KEY}` } })
  const out = engine.maskEgress(body, { host: 'db.example:8008', path: '/api/v1/sessions/x/messages' })
  assert.ok(out)
  assert.ok(!out.text.includes(email))
  const recent = engine.records.recent()
  assert.equal(recent.length, 1)
  assert.ok(!JSON.stringify(recent).includes(email))
  assert.ok(!JSON.stringify(recent).includes(KEY))
})

test('a CONNECT aimed at an egress host is refused, and one through a proxy too', () => {
  let forwarded = 0
  const downstream = new (class extends Dispatcher {
    override dispatch(): boolean {
      forwarded++
      return true
    }
  })()
  const gateway = new MaskingDispatcher(downstream, new PrivacyEngine(randomBytes(32), defaults), {
    egress: rules(['memory.example:8008'], { maxBytes: 1024, nonJson: 'block' }),
  })
  const errors: unknown[] = []
  // the shaped handler undici's own clients pass: the failure travels through
  // wrapHandler, which needs the request and response hooks beside onResponseError
  gateway.dispatch({ method: 'CONNECT', origin: 'http://proxy.example:3128', path: 'memory.example:8008' } as never, {
    onRequestStart() {},
    onResponseStart() {},
    onResponseData() {},
    onResponseEnd() {},
    onResponseError(_c: unknown, err: unknown) { errors.push(err) },
  } as never)
  assert.equal(forwarded, 0)
  assert.equal((errors[0] as { code?: string }).code, 'DSH_PRIVACY_GATEWAY_EGRESS')
})

test('a CONNECT to an IPv6 egress host is refused too', () => {
  let forwarded = 0
  const downstream = new (class extends Dispatcher {
    override dispatch(): boolean {
      forwarded++
      return true
    }
  })()
  const gateway = new MaskingDispatcher(downstream, new PrivacyEngine(randomBytes(32), defaults), {
    egress: rules(['[::1]:8008'], { maxBytes: 1024 }),
  })
  const errors: unknown[] = []
  gateway.dispatch({ method: 'CONNECT', origin: 'http://proxy.example:3128', path: '[::1]:8008' } as never, {
    onRequestStart() {}, onResponseStart() {}, onResponseData() {}, onResponseEnd() {},
    onResponseError(_c: unknown, err: unknown) { errors.push(err) },
  } as never)
  assert.equal(forwarded, 0)
  assert.equal((errors[0] as { code?: string }).code, 'DSH_PRIVACY_GATEWAY_EGRESS')
})

test('several hosts pasted at once become several entries', () => {
  const hosts = (raw: string[]): string[] => resolveConfig({ egressHosts: raw }).egressHosts.slice().sort()
  assert.deepEqual(hosts(['a.example, b.example']), ['a.example', 'b.example'])
  assert.deepEqual(hosts(['a.example\nb.example']), ['a.example', 'b.example'])
  assert.deepEqual(hosts(['a.example, a.example:443']), ['a.example'])
})

test('an ambiguous JSON body is never sent, whatever egressNonJson says', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    egress: rules([`127.0.0.1:${(new URL(base).port)}`], { maxBytes: 1024 * 1024, nonJson: 'pass' }),
  })
  try {
    const body = `{"role":"user","parts":[{"type":"text","text":"${KEY}"}],"parts":[]}`
    await assert.rejects(fetch(`${base}/api/v1/sessions/dsh-1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }), (err: unknown) => {
      assert.ok(err instanceof Error && err.cause instanceof Error && 'code' in err.cause)
      assert.equal((err.cause as { code: string }).code, 'DSH_PRIVACY_GATEWAY_EGRESS')
      return true
    })
    assert.equal(seen.length, 0)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('an engine that cannot mask egress never lets a body through, even with egressNonJson pass', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  // an older or partial engine: no egress half at all, and the permissive
  // non-JSON policy is on, which must not turn into "send it unmasked"
  const gateway = installGateway({ maskRequest: () => null }, {
    checkIntervalMs: 0,
    egress: rules([`127.0.0.1:${(new URL(base).port)}`], { maxBytes: 1024 * 1024, nonJson: 'pass' }),
  })
  try {
    await assert.rejects(fetch(`${base}/api/v1/sessions/dsh-1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'user', parts: [{ type: 'text', text: KEY }] }) }), (err: unknown) => {
      assert.ok(err instanceof Error && err.cause instanceof Error && 'code' in err.cause)
      assert.equal((err.cause as { code: string }).code, 'DSH_PRIVACY_GATEWAY_EGRESS')
      return true
    })
    assert.equal(seen.length, 0)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('a body whose size is known is refused without being read', async () => {
  const blob = new Blob(['x'.repeat(4096)])
  let read = false
  Object.defineProperty(blob, 'arrayBuffer', { value: async () => { read = true; return new ArrayBuffer(0) } })
  const buffered = new BufferedRequest({ onResponseError() {} } as never, blob)
  await assert.rejects(buffered.read(1024), (err: unknown) => err instanceof BodyTooLarge)
  assert.equal(read, false, 'a body past the limit must not be read first')
})

test('a downstream that throws fails the request instead of leaving it open', async () => {
  const downstream = new (class extends Dispatcher {
    override dispatch(): boolean {
      throw new Error('downstream exploded')
    }
  })()
  const gateway = new MaskingDispatcher(downstream, new PrivacyEngine(randomBytes(32), defaults), {
    egress: rules(['memory.example'], { maxBytes: 1024, nonJson: 'pass' }),
  })
  const errors: unknown[] = []
  let rejections = 0
  const onRejection = (): void => { rejections++ }
  process.on('unhandledRejection', onRejection)
  try {
    gateway.dispatch({ method: 'POST', origin: 'http://memory.example', path: '/x', body: 'role=user', headers: {} } as never, {
      onRequestStart() {}, onResponseStart() {}, onResponseData() {}, onResponseEnd() {},
      onResponseError(_c: unknown, err: unknown) { errors.push(err) },
    } as never)
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  assert.equal(errors.length, 1)
  assert.equal(rejections, 0, 'a failure must reach the caller, not the process')
})

test('an empty body carries nothing and goes as it is', async () => {
  const { seen, base, close } = await origin()
  const port = new URL(base).port
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    egress: rules([`127.0.0.1:${port}`], { maxBytes: 1024, nonJson: 'block' }),
  })
  try {
    const res = await fetch(`${base}/api/v1/sessions/x/commit`, { method: 'POST', body: '' })
    assert.equal(res.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.body, '')
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('a coding this gateway cannot read fails with the egress code and is recorded', async () => {
  const { seen, base, close } = await origin()
  const port = new URL(base).port
  const before = getGlobalDispatcher()
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  const gateway = installGateway(engine, {
    checkIntervalMs: 0,
    egress: rules([`127.0.0.1:${port}`], { maxBytes: 1024, nonJson: 'block' }),
  })
  try {
    await assert.rejects(fetch(`${base}/api/v1/search/search`, { method: 'POST', headers: { 'content-encoding': 'compress' }, body: 'x' }), (err: unknown) => {
      assert.equal((err as { cause?: { code?: string } }).cause?.code, 'DSH_PRIVACY_GATEWAY_EGRESS')
      return true
    })
    assert.equal(seen.length, 0)
    const recent = engine.records.recent()
    assert.equal(recent.length, 1)
    assert.equal(recent[0]?.what, 'egress')
    assert.equal(recent[0]?.failed, true)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('a body sent with a method without one is still masked', () => {
  // fetch refuses GET with a body; a client that dispatches directly need not
  let forwarded: string | undefined
  const downstream = new (class extends Dispatcher {
    override dispatch(opts: { body?: unknown }): boolean {
      forwarded = typeof opts.body === 'string' ? opts.body : Buffer.isBuffer(opts.body) ? opts.body.toString('utf8') : String(opts.body)
      return true
    }
  })()
  const gateway = new MaskingDispatcher(downstream, new PrivacyEngine(randomBytes(32), defaults), {
    egress: rules(['memory.example'], { maxBytes: 1024, nonJson: 'block' }),
  })
  return new Promise<void>((resolve, reject) => {
    gateway.dispatch({ method: 'GET', origin: 'http://memory.example', path: '/search', body: JSON.stringify({ query: KEY }), headers: {} } as never, {
      onRequestStart() {}, onResponseStart() {}, onResponseData() {}, onResponseEnd() { resolve() }, onResponseError() {},
    } as never)
    setTimeout(() => {
      try {
        assert.ok(forwarded !== undefined, 'the request was not sent')
        assert.ok(!forwarded.includes(KEY), 'a GET body carried the key through')
        assert.match(forwarded, EGRESS_MARK)
        resolve()
      } catch (err) {
        reject(err as Error)
      }
    }, 30)
  })
})

test('an egress record neither clears nor feeds the masking failure streak', () => {
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  const base = { time: new Date().toISOString(), host: 'store.example', tookMs: 0, n: 0, values: [], restored: 0, unmapped: 0 }
  engine.records.add({ ...base, what: 'chat', failed: true })
  assert.equal(engine.records.stats().failStreak, 1)
  // a memory write must not hide that model masking keeps failing
  engine.records.add({ ...base, what: 'egress' })
  assert.equal(engine.records.stats().failStreak, 1)
  // nor is a refused egress body the same alarm
  engine.records.add({ ...base, what: 'egress', failed: true })
  assert.equal(engine.records.stats().failStreak, 1)
})

test('a compressed egress body goes on decoded, with its headers rewritten', async () => {
  const { seen, base, close } = await origin()
  const port = new URL(base).port
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    egress: rules([`127.0.0.1:${port}`]),
  })
  try {
    const plain = JSON.stringify({ query: `token ${KEY}` })
    await fetch(`${base}/api/v1/search/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: gzipSync(Buffer.from(plain, 'utf8')),
    })
    const got = seen.at(-1)
    assert.ok(got)
    // what the store receives is the decoded text, not gzip labelled as plain
    assert.equal(got.headers['content-encoding'], undefined)
    assert.equal(Number(got.headers['content-length']), Buffer.byteLength(got.body, 'utf8'))
    assert.ok(!got.body.includes(KEY))
    assert.match(got.body, EGRESS_MARK)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('a model request to a host that is not an egress target goes by untouched', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  // `skip` true is what the stream half sets: the dispatcher is installed, and
  // every model request goes past it to the structured half (docs/adr/0040, 0042)
  const gateway = installGateway(engine, { checkIntervalMs: 0, skip: () => true, egress: rules(['other.example']) })
  try {
    const body = JSON.stringify({ messages: [{ role: 'user', content: `key ${KEY}` }] })
    await fetch(`${base}/api/v1/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    assert.equal(seen.at(-1)?.body, body, 'a model request must go by byte for byte')
    assert.equal(engine.records.recent().length, 0, 'and leave no record behind')
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})

test('a marker the gateway never wrote cannot carry a value in its kind', () => {
  // a crafted marker: the "kind" is an AWS key, short enough to fit the field
  const crafted = '⟦DSH_REDACTED:AKIAIOSFODNN7EXAMPLE_abcdefgh⟧'
  const out = maskEgressJSON(masker(), JSON.stringify({ note: `see ${crafted}` }))
  assert.ok(out)
  assert.ok(!out.text.includes('AKIAIOSFODNN7EXAMPLE'), 'a value rode out in the marker kind')
  // a marker of ours still goes as a marker, with its kind
  const own = '⟦DSH_REDACTED:API_KEY_abcdefgh⟧'
  const kept = maskEgressJSON(masker(), JSON.stringify({ note: own }))
  assert.ok(kept)
  assert.match(kept.text, /EGRESS_REDACTED:API_KEY_[a-z2-7]{8}/)
})

test('a name that only contains the namespace is still a host to look at', async () => {
  const { externalHosts } = await import('../src/redact/guard.ts')
  const { format } = await import('../src/redact/placeholder.ts')
  const marker = format('API_KEY', 'abcdefgh', 'DSH_REDACTED')
  assert.deepEqual(externalHosts(`https://${marker}/x`), [])
  const sneaky = externalHosts('https://evil-DSH_REDACTED-1.example/x')
  assert.ok(sneaky.length === 1, 'a host holding the namespace in passing must still be reported')
})

test('an egress body keeps no model exemption: allow, cookieKeep and the protected regions are not its rules (docs/adr/0042)', async () => {
  const { PrivacyEngine } = await import('../src/engine.ts')
  const { defaults, resolveConfig } = await import('../src/config.ts')
  const { randomBytes } = await import('node:crypto')
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({
    ...defaults,
    personal: true,
    // every one of these would exempt the same text on the model path
    allow: [KEY],
    cookieNames: ['session'],
    cookieKeep: ['session'],
    protectEnvBlock: true,
    protectTools: true,
  }))
  const body = JSON.stringify({
    messages: [{ role: 'user', parts: [{ type: 'text', text: `<env>${KEY}</env> cookie: session=${KEY}` }] }],
    tools: [{ name: 'read', description: `deploy with ${KEY}`, parameters: { type: 'object', properties: { k: { default: KEY } } } }],
  })
  const out = engine.maskEgress(body, { host: 'store.example', path: '/api/v1/sessions/s1/messages' })
  assert.ok(out)
  assert.ok(!out.text.includes(KEY), 'a store inherits none of the model path exemptions')
  assert.match(out.text, EGRESS_MARK)
})

test('a destination in excludeHosts is still masked on the egress path (docs/adr/0018, 0042)', async () => {
  const { seen, base, close } = await origin()
  const before = getGlobalDispatcher()
  const host = `127.0.0.1:${(new URL(base).port)}`
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    excludeHosts: [host],
    egress: rules([host]),
  })
  try {
    await (await fetch(`${base}/api/v1/sessions/dsh-1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'user', parts: [{ type: 'text', text: KEY }] }) })).text()
    assert.equal(seen.length, 1)
    assert.ok(!seen[0]?.body.includes(KEY), 'the model-path host exemption does not reach a store')
    assert.match(seen[0]?.body ?? '', EGRESS_MARK)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await close()
  }
})
