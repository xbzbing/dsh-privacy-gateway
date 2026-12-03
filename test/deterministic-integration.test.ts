import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'

import { defaults } from '../src/config.ts'
import { PrivacyEngine, RequestBlocked } from '../src/engine.ts'
import { Masker, type MaskOptions } from '../src/redact/mask.ts'
import { ValueTable } from '../src/redact/known.ts'
import { Restorer } from '../src/redact/restore.ts'
import { installGateway } from '../src/dispatcher.ts'

const PRIVATE = '0x' + ['8d3a0bc1', 'd90f4e72', 'ab51cf23', '981ade45'].join('').repeat(2)
const MNEMONIC = [...Array<string>(11).fill('abandon'), 'about'].join(' ')
const PHONE = ['+44', '7700', '900123'].join(' ')
const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1))
const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), type: 'pkcs8', format: 'der' })
const KEYPAIR = JSON.stringify([...seed, ...createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32)])

function setup(options: Partial<MaskOptions> = {}) {
  const table = new ValueTable(1000)
  const masker = new Masker(randomBytes(32), table, { secrets: true, personal: true, protectEnvBlock: true, protectTools: true, ...options })
  return { table, masker, restorer: new Restorer(table) }
}

test('both engine paths mask complete deterministic secrets and restore only when requested', () => {
  const content = `signer: ${PRIVATE}\nmnemonic: ${MNEMONIC}.\nphone: ${PHONE}`
  for (const shape of [false, true]) {
    const engine = new PrivacyEngine(randomBytes(32), { ...defaults, personal: true, shape, restoreLog: true })
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] })
    const exchange = engine.maskRequest(body, { host: 'api.invalid', path: '/v1/chat/completions' })
    assert.ok(exchange)
    const sent = JSON.parse(exchange.text).messages[0].content as string
    for (const v of [PRIVATE, MNEMONIC, PHONE]) assert.ok(!sent.includes(v))
    const reply = JSON.stringify({ choices: [{ message: { role: 'assistant', content: sent } }] })
    assert.equal(JSON.parse(exchange.restoreBody(reply)).choices[0].message.content, content)
    exchange.finish()
    const records = JSON.stringify(engine.records.recent(5))
    for (const v of [PRIVATE, MNEMONIC, PHONE]) assert.ok(!records.includes(v))
    const structured = engine.maskStructuredText(content)
    assert.ok(structured)
    assert.equal(structured.n, 3)
    assert.deepEqual(structured.hits.map((h) => h.kind), ['PRIVATE_KEY', 'SECRET', 'PHONE'])
  }
})

test('category switches and custom words keep their independent meanings', () => {
  const text = `signer: ${PRIVATE}\nmnemonic: ${MNEMONIC}.\nphone: ${PHONE}`
  const secretsOff = setup({ secrets: false }).masker.maskText(text)
  assert.ok(secretsOff.text.includes(PRIVATE) && secretsOff.text.includes(MNEMONIC))
  assert.ok(!secretsOff.text.includes(PHONE))
  const personalOff = setup({ personal: false }).masker.maskText(text)
  assert.ok(personalOff.text.includes(PHONE))
  assert.ok(!personalOff.text.includes(PRIVATE) && !personalOff.text.includes(MNEMONIC))
  const words = setup({ secrets: false, personal: false, words: ['Sam Lee', 'Example Street'] }).masker.maskText('Sam Lee lives on Example Street')
  assert.equal(words.n, 2)
  assert.ok(words.hits.every((h) => h.kind === 'TERM' && h.by === 'word'))
})

test('private key arrays in text are single values with exact restoration', () => {
  const { masker, restorer } = setup()
  const text = 'exported keypair: ' + KEYPAIR
  const result = masker.maskText(text)
  assert.equal(result.n, 1)
  assert.equal(result.hits[0]!.kind, 'PRIVATE_KEY')
  assert.equal(restorer.restoreText(result.text), text)
  const code = 'const exported = ' + KEYPAIR + ';'
  const escapedCode = masker.maskText(code, true)
  assert.equal(restorer.restoreText(escapedCode.text, true), code)
})

test('quoted array strings and mnemonic strings stay valid JSON and restore exactly', () => {
  const { masker, restorer } = setup()
  const args = JSON.stringify({ value: KEYPAIR, note: `mnemonic: ${MNEMONIC}` })
  const result = masker.maskText(args, true)
  assert.equal(result.n, 2)
  assert.doesNotThrow(() => JSON.parse(result.text))
  assert.equal(restorer.restoreText(result.text, true), args)
})

test('bare structured private-key arrays fail closed rather than changing JSON types', () => {
  const args = '{"keypair":' + KEYPAIR + '}'
  assert.throws(() => setup().masker.maskText(args, true), /private key arrays in structured JSON/)
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  assert.throws(() => engine.maskStructuredJSON(args), /private key arrays in structured JSON/)
  for (const note of ['"', '\\', '\\"', 'prefix " nested']) {
    const withEscapes = JSON.stringify({ note, keypair: JSON.parse(KEYPAIR) })
    assert.throws(() => setup().masker.maskText(withEscapes, true), /private key arrays in structured JSON/)
    const quoted = JSON.stringify({ note, keypair: KEYPAIR })
    const safe = setup()
    const masked = safe.masker.maskText(quoted, true)
    assert.equal(masked.n, 1)
    assert.equal(safe.restorer.restoreText(masked.text, true), quoted)
  }
  const unicodeQuote = '{"note":"\\u0022","keypair":' + KEYPAIR + '}'
  assert.throws(() => setup().masker.maskText(unicodeQuote, true), /private key arrays in structured JSON/)
  const protectedText = setup().masker.maskText(args, true, [{ start: 0, end: args.length }])
  assert.equal(protectedText.text, args)
  assert.equal(setup({ secrets: false }).masker.maskText(args, true).text, args)
  assert.equal(setup({ allow: [KEYPAIR] }).masker.maskText(args, true).text, args)
  const warned = setup({ actions: { PRIVATE_KEY: 'warn' } }).masker.maskText(args, true)
  assert.equal(warned.text, args)
  assert.equal(warned.hits[0]!.action, 'warn')
  const blocking = new PrivacyEngine(randomBytes(32), { ...defaults, actions: { ...defaults.actions, PRIVATE_KEY: 'block' } })
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'save', arguments: args } }] }] })
  assert.throws(() => blocking.maskRequest(body, { host: 'api.invalid', path: '/v1/chat/completions' }), RequestBlocked)
})

test('a verified keypair array outside tool arguments still fails closed', () => {
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  const keypair = JSON.parse(KEYPAIR) as number[]
  for (const body of [
    JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], metadata: { keypair } }),
    JSON.stringify({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'x', keypair }] }] }),
  ]) assert.throws(() => engine.maskRequest(body, { host: 'api.invalid', path: '/v1/chat/completions' }), /private key arrays/)
})

test('parsed private arrays have uniform policies across valid JSON number and whitespace spellings', () => {
  const bytes = JSON.parse(KEYPAIR) as number[]
  const variants = [
    '[' + bytes.join(',' + ' '.repeat(100)) + ']',
    '[' + bytes.map((n) => n + 'e0').join(',') + ']',
    '[' + bytes.map((n) => n + '.0').join(',') + ']',
    '[' + bytes.join(',\n') + ']',
  ]
  for (const value of variants) {
    const args = '{"canonicalArray":true,"keypair":' + value + '}'
    assert.throws(() => setup().masker.maskText(args, true), /private key arrays in structured JSON/)
    const off = setup({ secrets: false }).masker.maskText(args, true)
    assert.equal(off.text, args)
    assert.equal(setup({ allow: [KEYPAIR] }).masker.maskText(args, true).text, args)
    assert.equal(setup().masker.maskText(args, true, [{ start: 0, end: args.length }]).text, args)
    const warning = setup({ actions: { PRIVATE_KEY: 'warn' } }).masker.maskText(args, true)
    assert.equal(warning.text, args)
    assert.equal(warning.hits.length, 1, 'parsed and lexical scanners do not duplicate the array hit')
    const plain = setup()
    const masked = plain.masker.maskText(value)
    assert.equal(masked.n, 1)
    assert.equal(plain.restorer.restoreText(masked.text), value)
    const quoted = JSON.stringify({ note: 'a " quote', keypair: value })
    const textCase = setup()
    const textResult = textCase.masker.maskText(quoted, true)
    assert.equal(textResult.n, 1)
    assert.equal(textCase.restorer.restoreText(textResult.text, true), quoted)
    const labelled = 'keypair ' + value
    const engine = new PrivacyEngine(randomBytes(32), defaults, { names: () => ({ title: labelled, workspace: labelled }) })
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'save', arguments: args } }] }] })
    assert.throws(() => engine.maskRequest(body, { session: 's', host: 'api.invalid', path: '/v1/chat/completions' }), /private key arrays in structured JSON/)
    const failed = engine.records.recent(1)[0]!
    assert.equal(failed.title, undefined)
    assert.equal(failed.workspace, undefined)
    assert.ok(!JSON.stringify(failed).includes(value))
    const structured = new PrivacyEngine(randomBytes(32), { ...defaults, actions: { ...defaults.actions, PRIVATE_KEY: 'warn' } })
    const result = structured.maskStructuredJSON(args)!
    assert.equal(result.warned, 1)
    assert.equal(structured.values, 0, 'audit forms do not grant wire restoration authority')
    assert.notEqual(structured.auditText(labelled), labelled)
  }
  const repeated = '{"keypair":' + variants[1] + ',"keypair":[]}'
  assert.throws(() => setup().masker.maskText(repeated, true), /private key arrays in structured JSON/)
  const oversized = '[' + bytes.join(',' + ' '.repeat(300)) + ']'
  const document = '{"keypair":' + oversized + '}'
  assert.throws(() => setup().masker.maskText(oversized), /safe exact-restoration limit/)
  assert.throws(() => setup({ actions: { PRIVATE_KEY: 'warn' } }).masker.maskText(document, true), /safe exact-restoration limit/)
  assert.equal(setup({ allow: [KEYPAIR] }).masker.maskText(document, true).text, document)
  assert.equal(setup().masker.maskText(document, true, [{ start: 0, end: document.length }]).text, document)
})

test('protected host text and tools remain byte-identical with new detectors', () => {
  const { masker } = setup()
  const text = `mnemonic: ${MNEMONIC}`
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'system', content: '<env>\n' + text + '\n</env>' }], tools: [{ name: 'x', description: text }] })
  assert.equal(masker.maskJSON(body)!.text, body)
  assert.equal(masker.maskText(text, false, [{ start: 0, end: text.length }]).text, text)
})

test('typed Anthropic and Gemini arguments apply the same private-array policies as string arguments', () => {
  const pair = JSON.parse(KEYPAIR)
  const bodies = [
    { model: 'm', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'save', input: { note: 'a " quote', keypair: pair } }] }] },
    { contents: [{ role: 'model', parts: [{ functionCall: { name: 'save', args: { keypair: pair } } }] }] },
    { model: 'm', messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'save', arguments: { keypair: pair } } }] }] },
  ]
  for (const body of bodies) {
    const raw = JSON.stringify(body)
    const info = { host: 'api.invalid', path: '/v1/chat/completions' }
    const masking = new PrivacyEngine(randomBytes(32), defaults)
    assert.throws(() => masking.maskRequest(raw, info), /private key arrays in structured JSON/)
    const allowed = new PrivacyEngine(randomBytes(32), { ...defaults, allow: [KEYPAIR] })
    assert.equal(allowed.maskRequest(raw, info)!.text, raw)
    const off = new PrivacyEngine(randomBytes(32), { ...defaults, secrets: false })
    assert.equal(off.maskRequest(raw, info)!.text, raw)
    const warning = new PrivacyEngine(randomBytes(32), { ...defaults, actions: { ...defaults.actions, PRIVATE_KEY: 'warn' } })
    const exchange = warning.maskRequest(raw, info)!
    assert.equal(exchange.text, raw)
    exchange.finish()
    const record = warning.records.recent(1)[0]!
    assert.equal(record.values[0]!.action, 'warn')
    assert.ok(!JSON.stringify(record).includes(KEYPAIR))
    const blocking = new PrivacyEngine(randomBytes(32), { ...defaults, actions: { ...defaults.actions, PRIVATE_KEY: 'block' } })
    assert.throws(() => blocking.maskRequest(raw, info), RequestBlocked)
  }
})

test('legacy phone matching cannot override contradictory ID and unit contexts', () => {
  for (const text of ['order_id=+8613912345678', 'phoneOrderId: "+8613912345678"', 'phone: 13912345678 milliseconds', 'contact run_id=+8613912345678', 'phone: 13912345678 00000000', 'phone: +86 13912345678 00000000', 'phone: 13912345678 ext. 123456789', '+999 13912345678', '+1 13912345678']) {
    const { masker, table } = setup()
    assert.equal(masker.maskText(text).text, text)
    assert.equal(table.size, 0)
  }
  assert.equal(setup().masker.maskText('phone: 13912345678').n, 1)
})

test('generic secret rules do not learn public wallet derivatives, but known values and words still protect them', () => {
  for (const subject of ['hash of private key: ', 'public key derived from private key: ', 'address of private key: ', 'PUBLIC_PRIVATE_KEY=', 'private_key_hash=']) {
    const text = subject + PRIVATE
    const { masker, table } = setup()
    assert.equal(masker.maskText(text).text, text)
    assert.equal(table.size, 0)
    assert.equal(setup({ words: [PRIVATE] }).masker.maskText(text).hits[0]!.by, 'word')
    const known = setup()
    known.masker.maskText('signer: ' + PRIVATE)
    const repeated = known.masker.maskText(text)
    assert.equal(repeated.n, 1)
    assert.equal(repeated.hits[0]!.by, 'known')
  }
  assert.equal(setup().masker.maskText('DB_PASSWORD_HASH=' + PRIVATE).n, 1, 'unrelated password hashes retain existing credential protection')
})

test('real fetch never dispatches a verified typed private array, while quoted key strings are masked', async () => {
  const seen: string[] = []
  const warnings: unknown[][] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => { seen.push(Buffer.concat(chunks).toString('utf8')); res.end('{}') })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/v1/chat/completions`
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, logger: { warn: (...args: unknown[]) => warnings.push(args) } })
  const body = (keypair: unknown) => JSON.stringify({ model: 'm', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'save', input: { note: 'a " quote', keypair } }] }] })
  try {
    const error = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(JSON.parse(KEYPAIR)) }).then(
      () => assert.fail('private array reached origin'),
      (e: unknown) => e as Error & { cause?: { code?: string } },
    )
    assert.equal(error.cause?.code, 'DSH_PRIVACY_GATEWAY_FAIL_CLOSED')
    assert.equal(seen.length, 0)
    assert.ok(!JSON.stringify(warnings).includes(KEYPAIR))
    const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(KEYPAIR) })
    await reply.text()
    assert.equal(seen.length, 1)
    assert.ok(!seen[0]!.includes(KEYPAIR))
    assert.ok(seen[0]!.includes('DSH_REDACTED'))
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
