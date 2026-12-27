import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Dispatcher } from 'undici'

import { defaults, resolveConfig } from '../src/config.ts'
import { MaskingDispatcher } from '../src/dispatcher.ts'
import { PrivacyEngine } from '../src/engine.ts'
import { OutboundTracker } from '../src/outbound.ts'
import { makeSkip, routeStream, type MaskingOwner } from '../src/providers.ts'
import { QueryEngine } from '../src/query.ts'
import { dayOf, emptyTotals, RecordStore, type MaskRecord, type Totals } from '../src/records.ts'
import { prepareFileWrite } from '../src/redact/file-write.ts'
import { maskEgressJSON } from '../src/redact/egress.ts'
import { ValueTable } from '../src/redact/known.ts'
import { Masker } from '../src/redact/mask.ts'
import { newTally, Restorer, RestoreBufferExceeded } from '../src/redact/restore.ts'
import { maskStructuredRequest } from '../src/stream.ts'
import { RequestController } from '../src/transport/request.ts'
import { connectTarget, targetHost } from '../src/transport/target.ts'
import { headerValue, replayHeaders } from '../src/transport/wire.ts'
import { RestoringHandler } from '../src/transport/reply.ts'
import { makeToolListeners, type ToolListener } from '../src/tool-restore.ts'
import { CRYPTO_BUDGET } from '../src/redact/crypto.ts'
import { rangeDays } from '../src/client/view.ts'

const KEY = 'sk-' + 'proj-review-fixture0123456789abcdef'
const INFO = { host: 'api.example.com', path: '/v1/chat/completions', session: 's' }
const bodyOf = (content: string) => JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] })
const mkdtemp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))
const mark = (kind: string, hash: string, namespace = 'DSH'): string => `⟦${namespace}_REDACTED:${kind}_${hash}⟧`
const dsh = (kind: string, hash: string) => mark(kind, hash)
const egress = (kind: string, hash: string) => mark(kind, hash, 'EGRESS')
const dshRegex = (kind: string, hash: string) => new RegExp(dsh(kind, hash))
const masker = () => new Masker(randomBytes(32), new ValueTable(200), { secrets: true, protectTools: false, protectEnvBlock: false, egress: true })

test('targetHost follows the connection origin and names proxy absolute-form separately', () => {
  assert.equal(targetHost({ origin: 'https://api.example.com', path: '//store.example/api', method: 'POST' } as never)?.host, 'api.example.com')
  assert.equal(targetHost({ origin: 'https://api.example.com', path: '/v1/chat/completions', method: 'POST' } as never)?.host, 'api.example.com')
  assert.equal(targetHost({ origin: 'http://proxy.example:8080', path: 'https://store.example/api', method: 'POST' } as never)?.host, 'store.example')
  assert.equal(connectTarget({ origin: 'http://proxy.example:8080', path: 'store.example:8443', method: 'CONNECT' } as never)?.host, 'store.example:8443')
})

test('history ranges use the host calendar day in the named time zone', () => {
  const instant = new Date('2026-12-26T12:00:00Z')
  assert.deepEqual(rangeDays('today', 'America/Los_Angeles', instant), { from: '2026-12-26', to: '2026-12-27' })
  assert.deepEqual(rangeDays('today', 'Pacific/Kiritimati', instant), { from: '2026-12-27', to: '2026-12-28' })
  assert.deepEqual(rangeDays('week', 'Pacific/Kiritimati', instant), { from: '2026-12-21', to: '2026-12-28' })
  assert.deepEqual(rangeDays('month', 'America/Los_Angeles', instant), { from: '2026-11-27', to: '2026-12-27' })
})

test('a model call keeps its dispatcher responsibility across a hot mode switch', async () => {
  let owner: MaskingOwner = 'dispatcher'
  const skip = makeSkip({ owner: () => owner, sessionOff: () => false })
  async function* probe() {
    owner = 'stream'
    yield skip()
  }
  const it = routeStream('openai', [], probe, 's', 'dispatcher')[Symbol.asyncIterator]()
  assert.equal((await it.next()).value, false)
  owner = 'dispatcher'
  async function* streamProbe() {
    yield skip()
  }
  const fixed = routeStream('openai', [], streamProbe, 's', 'stream')[Symbol.asyncIterator]()
  assert.equal((await fixed.next()).value, true)
  owner = 'off'
  assert.equal(skip(), true)
})

test('outbound observation neither consumes nor changes a one-shot header iterable', () => {
  const headers = {
    *[Symbol.iterator]() {
      yield ['authorization', 'Bearer keep']
      yield ['x-trace', 'trace-1']
    },
  }
  const seen: Array<[string, unknown]> = []
  const downstream = {
    dispatch(opts: { headers: unknown }) {
      seen.push(['authorization', headerValue(opts.headers as never, 'authorization')], ['x-trace', headerValue(opts.headers as never, 'x-trace')])
      return true
    },
  } as unknown as Dispatcher
  const gateway = new MaskingDispatcher(downstream, new PrivacyEngine(randomBytes(32), defaults), { outbound: new OutboundTracker() })
  const replay = replayHeaders(headers as never)
  assert.equal(headerValue(replay, 'authorization'), 'Bearer keep')
  assert.equal(headerValue(replay, 'x-trace'), 'trace-1')
  assert.equal(headerValue(replay, 'authorization'), 'Bearer keep', 'the normalized headers are replayable')
  gateway.dispatch({ origin: 'http://example.invalid', path: '/health', method: 'GET', headers: headers as never }, {} as never)
  assert.deepEqual(seen, [['authorization', 'Bearer keep'], ['x-trace', 'trace-1']])
})

test('a short custom word masks a text whose entire value is that word', () => {
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, words: ['甲乙'] }))
  const preview = engine.preview('甲乙')
  assert.equal(preview.n, 1)
  assert.match(preview.text, dshRegex('TERM', '[a-z2-7]{8}'))
  const model = engine.maskStructuredText('甲乙')
  assert.equal(model?.n, 1)
  assert.match(model?.text ?? '', dshRegex('TERM', '[a-z2-7]{8}'))
  const egressed = engine.maskEgress(JSON.stringify({ query: '甲乙' }), { host: 'store.example', path: '/api' })
  assert.equal(egressed?.n, 1)
  assert.match(egressed?.text ?? '', new RegExp(egress('TERM', '[a-z2-7]{8}')))
  const masked = engine.maskRequest(bodyOf('甲乙'), INFO)
  assert.match(masked?.text ?? '', dshRegex('TERM', '[a-z2-7]{8}'))
})

test('a context-only secret made into a shape is changed again on egress without a finder hit', () => {
  const key = randomBytes(32)
  const table = new ValueTable(200)
  const options = { secrets: true, protectTools: false, protectEnvBlock: false }
  const value = 'ordinaryPassphraseForShapeOnly'
  const masked = new Masker(key, table, { ...options, shape: true }).maskText(`password=${value}`).text
  const pseudo = masked.slice('password='.length)
  assert.ok(pseudo !== value && table.shapes > 0)
  const egressMasker = new Masker(key, table, { ...options, egress: true })
  const out = maskEgressJSON(egressMasker, JSON.stringify({ query: `earlier ${pseudo}` }))
  assert.ok(out)
  assert.ok(!out.text.includes(pseudo))
  assert.match(out.text, new RegExp(egress('SECRET', '[a-z2-7]{8}')))
  const restored = new Restorer(table).restoreText(JSON.parse(out.text).query)
  assert.ok(!restored.includes(value))
  assert.ok(!restored.includes(pseudo))
})

test('detail and statistics project history text without rewriting gateway labels', () => {
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, words: ['LaterCodename', 'API', 'rule'] }))
  const row: MaskRecord = {
    key: 1, time: new Date().toISOString(), tookMs: 1, what: 'chat', host: 'LaterCodename.example', n: 1,
    layer: 'stream',
    values: [{
      placeholder: dsh('API_KEY', 'aaaaaaaa'), kind: 'API_KEY', finder: 'rule', head: 'sk-', len: 20, n: 2,
      at: { path: 'messages.0.LaterCodename', role: 'user' }, elsewhere: [{ path: 'messages.1.LaterCodename', role: 'assistant' }],
    }], restored: 0, unmapped: 0,
  }
  const shown = engine.detail(row)
  assert.equal(shown.layer, 'stream')
  assert.ok(!JSON.stringify(shown).includes('LaterCodename'))
  const totals: Totals = {
    ...emptyTotals(), requests: 5, n: 7,
    kinds: { API_KEY: 2, TERM: 1 },
    finders: { rule: 2, word: 1 },
    hosts: { LaterCodename: 2, latercodename: 1, '': 4 },
    models: { LaterCodename: 1 },
  }
  const stats = engine.projectStats({ today: totals, week: totals, month: totals, failStreak: 0 })
  assert.ok(!JSON.stringify(stats).includes('LaterCodename'))
  assert.deepEqual(stats.today.kinds, { API_KEY: 2, TERM: 1 }, 'custom words must not rewrite kind labels')
  assert.deepEqual(stats.today.finders, { rule: 2, word: 1 }, 'custom words must not rewrite finder labels')
  assert.equal(stats.today.hosts[''], 4, 'an unknown host keeps its count in the distribution')
  assert.equal(Object.values(stats.today.hosts).reduce((a, b) => a + b, 0), 7)
  assert.equal(Object.values(stats.today.models).reduce((a, b) => a + b, 0), 1)
  assert.equal(stats.today.requests, 5)
  assert.equal(stats.failStreak, 0)
})

test('the cryptographic derivation budget is shared across all fields of a structured request', () => {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  const encode58 = (bytes: Buffer): string => {
    let n = BigInt('0x' + bytes.toString('hex'))
    let out = ''
    while (n > 0n) {
      out = alphabet[Number(n % 58n)] + out
      n /= 58n
    }
    for (const byte of bytes) {
      if (byte !== 0) break
      out = '1' + out
    }
    return out
  }
  const pairs = Array.from({ length: 257 }, (_, i) => {
    const seed = createHash('sha256').update(`review-budget-${i}`).digest()
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
    const pub = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x!, 'base64url')
    return encode58(Buffer.concat([seed, pub]))
  })
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, personal: false }))
  const outcome = maskStructuredRequest(engine, { messages: [{ role: 'user', content: `${pairs.slice(0, 128).join(' ')} ` }, { role: 'user', content: pairs.slice(128).join(' ') }] }, 'openai', 's', 'chat')
  const placeholders = JSON.stringify(outcome.request).match(new RegExp(dsh('PRIVATE_KEY', '[a-z2-7]{8}'), 'g'))
  assert.equal(placeholders?.length, 256)
  assert.ok(JSON.stringify(outcome.request).includes(pairs[256]!), 'the candidate past the request budget stays as it came')
})

test('a streaming reply bounds both its unfinished event and its held tool event run', () => {
  const table = new ValueTable(10)
  table.put(dsh('API_KEY', 'aaaaaaaa'), 'API_KEY', KEY)
  const restorer = new Restorer(table, 'block')
  const longEvent = restorer.stream(newTally(), 128)
  assert.throws(() => longEvent.push(Buffer.from('data: ' + 'x'.repeat(300))), RestoreBufferExceeded)
  const stream = restorer.stream(newTally(), 400)
  const event = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'a'.repeat(50) } })}\n\n`
  assert.equal(stream.push(Buffer.from(event)), '')
  assert.throws(() => stream.push(Buffer.from(event)), RestoreBufferExceeded)
})

test('streaming pending bytes are counted across decoded chunks and reset as events drain', () => {
  const table = new ValueTable(10)
  const restorer = new Restorer(table, 'block')
  const stream = restorer.stream(newTally(), 16)
  const complete = 'data: {}\n\n'
  for (let i = 0; i < 3; i++) assert.equal(stream.push(Buffer.from(complete)), complete, 'completed events do not accumulate')
  assert.equal(stream.push(Buffer.from('data: ')), '')
  const eAcute = Buffer.from('é', 'utf8')
  assert.equal(stream.push(eAcute.subarray(0, 1)), '', 'a split code point counts only once it decodes')
  assert.equal(stream.push(eAcute.subarray(1)), '')
  assert.equal(stream.push(Buffer.from('a'.repeat(8))), '')
  assert.throws(() => stream.push(Buffer.from('a')), RestoreBufferExceeded)
})

test('egress bare-array verification shares the request derivation budget', () => {
  const budget = { left: CRYPTO_BUDGET }
  const arrays = Array.from({ length: 300 }, () => Array.from({ length: 64 }, (_, i) => i))
  const out = maskEgressJSON(masker(), JSON.stringify({ values: arrays }), '', budget)
  assert.ok(out)
  assert.equal(out.n, 0)
  assert.equal(budget.left, 0, 'the request stops deriving after its shared budget is spent')
})

test('a failed streaming reply is recorded as partial, not as executed', async () => {
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, restoreLog: true }))
  const exchange = engine.maskRequest(bodyOf(`key ${KEY}`), INFO)!
  assert.equal(exchange.restoring(), true)
  const placeholder = JSON.parse(exchange.text).messages[0].content as string
  const controller = new RequestController()
  const errors: Error[] = []
  const next = {
    onResponseStart() {},
    onResponseData() {},
    onResponseError(_c: unknown, err: Error) { errors.push(err) },
  }
  const wire = { rawHeaders: [], aborted: false, paused: false, abort() {}, pause() {}, resume() {} }
  const handler = new RestoringHandler(next as never, exchange, undefined, controller, partial => exchange.finish(partial), 1024)
  handler.onResponseStart(wire as never, 200, { 'content-type': 'text/event-stream' } as never)
  handler.onResponseData(wire as never, Buffer.from(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: placeholder } })}\n\n`))
  handler.onResponseData(wire as never, Buffer.from('data: ' + 'x'.repeat(2048)))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(errors.length, 1)
  assert.match(errors[0]?.message ?? '', /past the 1024-byte limit/)
  const record = engine.records.recent(1)[0]
  assert.ok(record?.detection)
  assert.equal(record.detection.unknown.state, 'partial')
  assert.deepEqual(record.detection.unknown.reasons, ['incomplete-reply'])
})

test('a prepared file write keeps the exact mapping identity, not just its tag and value', () => {
  const tag = dsh('API_KEY', 'aaaaaaaa')
  const table = new ValueTable(2)
  table.put(tag, 'API_KEY', KEY)
  table.noteMasked('s', tag)
  const prepared = prepareFileWrite(table, 's', 'write', { content: tag }, 'block', () => {})!
  assert.equal(prepared.args.content, KEY)
  assert.equal(prepared.authorize(), true)
  table.put(dsh('SECRET', 'bbbbbbbb'), 'SECRET', 'another-value')
  table.put(dsh('SECRET', 'cccccccc'), 'SECRET', 'third-value')
  assert.equal(table.toolValue('s', tag), undefined)
  table.put(tag, 'API_KEY', KEY)
  table.noteMasked('s', tag)
  assert.equal(table.toolValue('s', tag), KEY)
  assert.equal(prepared.authorize(), false, 'a new mapping with the same tag and value does not revive prior approval')
})

test('an evicted file mapping cannot be dispatched after approval preparation', async () => {
  for (const phase of ['prepare', 'dispatch'] as const) {
    const tag = dsh('API_KEY', 'aaaaaaaa')
    const table = new ValueTable(2)
    table.put(tag, 'API_KEY', KEY)
    table.noteMasked('s', tag)
    const prepared = prepareFileWrite(table, 's', 'write', { content: tag }, 'block', () => {})!
    assert.equal(prepared.args.content, KEY)
    assert.equal(prepared.authorize(), true)
    const evict = (): void => {
      table.put(dsh('SECRET', 'bbbbbbbb'), 'SECRET', 'another-value')
      table.put(dsh('SECRET', 'cccccccc'), 'SECRET', 'third-value')
    }
    const exec = {
      name: 'write', agent: { id: 's' }, callId: 'call', arguments: { content: tag }, signal: new AbortController().signal,
      definition: { host: 'bound' }, toolStep: { declares: () => true },
    }
    let writes = 0, fallbacks = 0, dispatches = 0
    const listener: ToolListener = makeToolListeners({
      authorization: () => exec.toolStep,
      prepare: () => prepared,
      pipeline: () => ({
        async prepare(input) {
          if (phase === 'prepare') evict()
          return { kind: 'dispatch', exec: { ...input, definition: exec.definition } }
        },
        async dispatch(target) {
          dispatches++
          if (phase === 'dispatch') evict()
          const result = await listener(target, async () => {
            writes++
            return { isError: false, value: { before: KEY, after: KEY }, content: [] }
          })
          return { result }
        },
      }),
    }).execute
    const result = await listener(exec, async () => {
      fallbacks++
      return { isError: false, content: [] }
    })
    assert.equal(result.isError, true, phase)
    assert.equal(writes, 0, `${phase}: no file write executed`)
    assert.equal(fallbacks, 0, `${phase}: no unmasked fallback ran`)
    assert.equal(dispatches, phase === 'prepare' ? 0 : 1, phase)
    assert.equal(table.toolValue('s', tag), undefined)
    assert.ok(!JSON.stringify(result).includes(KEY))
  }
})

test('query drops overwritten ring rows, decodes cross-chunk UTF-8 and revokes snapshots on reset', async () => {
  const dir = mkdtemp('pgw-review-query-')
  const store = new RecordStore({ dir, keepDays: 30, keepBytes: 1 << 24, keepRecords: 1 })
  try {
    await store.loaded
    store.add({ time: new Date().toISOString(), tookMs: 1, what: 'chat', host: 'h', n: 1, values: [], restored: 0, unmapped: 0 })
    await store.close()
    const second = new RecordStore({ dir, keepDays: 30, keepBytes: 1 << 24, keepRecords: 1 })
    await second.loaded
    second.add({ time: new Date().toISOString(), tookMs: 1, what: 'chat', host: 'h', n: 1, values: [], restored: 0, unmapped: 0 })
    const q = new QueryEngine({ store: second, project: text => text, timeZone: 'Asia/Shanghai' })
    const reply = await q.run({ mode: 'start', from: dayOf(new Date()), to: '9999-12-31', event: 'all' })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    assert.equal(reply.page.matchedRequests, 2)
    const ref = reply.page.items[0]?.ref
    assert.ok(ref)
    await q.reset()
    assert.equal((await q.run({ mode: 'page', snapshotId: reply.page.snapshotId, index: 0 })).status, 'error')
    assert.ok('code' in await q.detail(ref))
    await q.dispose()
    await second.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const dir2 = mkdtemp('pgw-review-utf8-')
  try {
    const now = new Date().toISOString()
    const record = { key: 1, time: now, tookMs: 1, what: 'chat', host: 'h', n: 1, values: [], restored: 0, unmapped: 0 }
    const empty = JSON.stringify({ ...record, title: '' })
    const prefix = empty.indexOf('"title":""') + '"title":"'.length
    const title = 'a'.repeat((1 << 20) - 2 - prefix) + '😀tail'
    const one = JSON.stringify({ ...record, title })
    const two = JSON.stringify({ ...record, key: 2, title: '第二行' })
    writeFileSync(join(dir2, `${dayOf(new Date())}.jsonl`), `${one}\n${two}\n`)
    const s = new RecordStore({ dir: dir2, keepDays: 30, keepBytes: 1 << 24, keepRecords: 1 })
    await s.loaded
    const q = new QueryEngine({ store: s, project: text => text })
    const reply = await q.run({ mode: 'start', from: dayOf(new Date()), to: '9999-12-31', event: 'all', limit: 50 })
    assert.ok(reply.status === 'ready' || reply.status === 'partial')
    assert.equal(reply.page.matchedRequests, 2)
    assert.equal(reply.page.items[1]?.from, title)
    const longRef = reply.page.items[1]?.ref
    assert.ok(longRef)
    const detail = await q.detail(longRef)
    assert.ok('row' in detail)
    assert.equal(detail.row.title, title)
    await q.dispose()
    await s.close()
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})
