import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, defaults, LIVE_FIELDS, liveMark, resolveConfig, type ToolGuard } from '../src/config.ts'
import { addEntry, choiceValue, countValue, FIELDS, GROUPS, groupSummary, listValue, parseCount, pickedSummary, removeEntry, riskOf, switchValue, type FieldSpec } from '../src/client/fields.ts'
import { en, zh } from '../src/client/locales.ts'
import { toggleExcluded } from '../src/client/providerChoice.ts'
import { WriteQueue, type QueueState } from '../src/client/writeQueue.ts'

test('the page’s defaults are the host’s', () => {
  for (const f of FIELDS) assert.deepEqual(f.default, defaults[f.key], f.key)
})

test('local file restoration defaults on independently of reply restoration and follows live edits', () => {
  const initial = resolveConfig()
  assert.equal(initial.restoreTools, true)
  assert.equal(initial.restoreLog, false)
  assert.equal(initial.toolGuard, 'block')
  for (const toolGuard of ['off', 'warn', 'block'] as const) assert.equal(resolveConfig({ toolGuard }).toolGuard, toolGuard)
  assert.equal(resolveConfig({ toolGuard: 'invalid' as ToolGuard }).toolGuard, 'block')
  let current = true
  const config = { restoreTools: { get: () => current } }
  const before = liveMark(resolveConfig(config))
  current = false
  const after = resolveConfig(config)
  assert.equal(after.restoreTools, false)
  assert.equal(after.restoreLog, false)
  assert.notEqual(liveMark(after), before)
})

test('every field the page edits is volatile, so the settings service lets it be written', () => {
  assert.ok(Config, 'schemastery is a devDependency: the tests build the real schema')
  const root = Config.toJSON() as unknown as { uid: number; refs: Record<number, { dict?: Record<string, number> }> }
  const dict = root.refs[root.uid]?.dict ?? {}
  for (const f of FIELDS) {
    const node = root.refs[dict[f.key] as number] as { meta?: { volatile?: boolean; default?: unknown } } | undefined
    assert.equal(node?.meta?.volatile, true, f.key)
    assert.deepEqual(node?.meta?.default, f.default, f.key)
  }
})

test('the gateway rebuilds from every volatile field the page edits, the layer among them', () => {
  const page: string[] = FIELDS.map((f) => f.key).filter((k) => k !== 'showPanel' && k !== 'excludeProviders')
  assert.deepEqual([...page].sort(), [...LIVE_FIELDS].sort())
})

test('every field, choice and group has its words in both languages', () => {
  const keys: string[] = GROUPS.map((g) => `cfg.g.${g}`)
  keys.push('cfg.inert.restoreTools')
  for (const f of FIELDS) {
    keys.push(`cfg.f.${f.key}`, `cfg.f.${f.key}.hint`)
    if (f.kind === 'list') keys.push(`cfg.f.${f.key}.placeholder`)
    if (f.kind === 'choice') for (const c of f.choices) keys.push(`cfg.f.${f.key}.${c}`)
    if (f.risk) keys.push(`cfg.r.${f.key}`, `cfg.risk.${f.risk}.title`, `cfg.risk.${f.risk}.ack`)
  }
  for (const k of keys) {
    assert.equal(typeof (zh as Record<string, string>)[k], 'string', `zh ${k}`)
    assert.equal(typeof (en as Record<string, string>)[k], 'string', `en ${k}`)
  }
  for (const g of GROUPS) assert.ok(FIELDS.some((f) => f.group === g), g)
})

test('a form value falls back to the default when unset or of the wrong kind', () => {
  assert.equal(switchValue(undefined, true), true)
  assert.equal(switchValue(false, true), false)
  assert.equal(choiceValue('warn', ['off', 'warn'], 'off'), 'warn')
  assert.equal(choiceValue('nope', ['off', 'warn'], 'off'), 'off')
  assert.deepEqual(listValue(undefined, ['a']), ['a'])
  assert.deepEqual(listValue(['x', 1, 'y'], []), ['x', 'y'])
  assert.equal(countValue(7.9, 1, 30), 7)
  assert.equal(countValue(0, 1, 30), 30)
})

test('a list entry is trimmed, and a duplicate or an empty one is not added', () => {
  assert.deepEqual(addEntry(['Acme'], '  Zeta ', false), ['Acme', 'Zeta'])
  assert.equal(addEntry(['Acme'], '   ', false), undefined)
  assert.equal(addEntry(['Acme'], 'Acme', false), undefined)
  // words match as written; allow in any case
  assert.deepEqual(addEntry(['Acme'], 'acme', false), ['Acme', 'acme'])
  assert.equal(addEntry(['Acme'], 'ACME', true), undefined)
  assert.deepEqual(removeEntry(['a', 'b', 'c'], 'b'), ['a', 'c'])
})

test('a count is a whole number at least the minimum', () => {
  assert.equal(parseCount('14', 1), 14)
  assert.equal(parseCount(' 3 ', 1), 3)
  assert.equal(parseCount('0', 1), undefined)
  assert.equal(parseCount('1.5', 1), undefined)
  assert.equal(parseCount('', 1), undefined)
  assert.equal(parseCount('-2', 1), undefined)
})

test('the provider button names up to two, then the count', () => {
  assert.deepEqual(pickedSummary([], '、'), { kind: 'none' })
  assert.deepEqual(pickedSummary(['A', 'B'], '、'), { kind: 'some', names: 'A、B' })
  assert.deepEqual(pickedSummary(['A', 'B', 'C'], ', '), { kind: 'many', names: 'A, B', n: 3 })
})

test('a folded group says its state in words both languages have', () => {
  const all = [
    {},
    { enabled: false },
    { intercept: 'stream' },
    { restoreTools: false, toolGuard: 'off' },
    { secrets: false, personal: false, shape: true, toolGuard: 'block', restoreLog: true },
    { personal: true, toolGuard: 'warn', words: ['a', 'b'], allow: ['c'] },
    { record: false, vendorView: true, showPanel: true, excludeProviders: ['x', 'y'] },
  ]
  for (const value of all)
    for (const g of GROUPS)
      for (const p of groupSummary(g, value)) {
        assert.equal(typeof (zh as Record<string, string>)[p.key], 'string', `zh ${p.key}`)
        assert.equal(typeof (en as Record<string, string>)[p.key], 'string', `en ${p.key}`)
      }
})

test('a folded group’s summary follows the settings, falling back to the defaults', () => {
  const keys = (g: Parameters<typeof groupSummary>[0], v: Record<string, unknown>) => groupSummary(g, v).map((p) => p.key)
  assert.deepEqual(keys('mask', {}), ['cfg.s.intercept.dispatcher', 'cfg.s.secrets', 'cfg.s.toolGuard.block', 'cfg.s.restoreTools'])
  assert.deepEqual(keys('mask', { toolGuard: 'invalid' }), keys('mask', {}))
  assert.deepEqual(keys('mask', { restoreTools: false, toolGuard: 'off' }), ['cfg.s.intercept.dispatcher', 'cfg.s.secrets', 'cfg.s.toolGuard.off'])
  assert.deepEqual(groupSummary('mask', { enabled: false }), [{ key: 'cfg.s.maskOff', off: true }])
  assert.deepEqual(keys('mask', { secrets: false }), ['cfg.s.intercept.dispatcher', 'cfg.s.maskKeysOnly', 'cfg.s.toolGuard.block', 'cfg.s.restoreTools'])
  assert.deepEqual(keys('mask', { secrets: false, maskKeys: false }), ['cfg.s.intercept.dispatcher', 'cfg.s.maskNothing', 'cfg.s.toolGuard.block', 'cfg.s.restoreTools'])
  assert.deepEqual(keys('mask', { personal: true, shape: true, toolGuard: 'warn', restoreLog: true }), ['cfg.s.intercept.dispatcher', 'cfg.s.secrets', 'cfg.s.personal', 'cfg.s.shape', 'cfg.s.toolGuard.warn', 'cfg.s.restoreLog'])
  // the layer is said first, for under llm/stream two of the switches below do nothing
  assert.deepEqual(keys('mask', { intercept: 'stream' }), ['cfg.s.intercept.stream', 'cfg.s.secrets', 'cfg.s.toolGuard.block', 'cfg.s.restoreTools'])
  assert.deepEqual(groupSummary('lists', { words: ['a', 'b'] }), [
    { key: 'cfg.s.words', params: { n: 2 } },
    { key: 'cfg.s.allow', params: { n: 0 } },
  ])
  assert.deepEqual(groupSummary('record', { keepDays: 7 }), [{ key: 'cfg.s.record', params: { n: 7 } }])
  assert.deepEqual(keys('record', { record: false, vendorView: true }), ['cfg.s.recordOff', 'cfg.s.vendorView'])
  assert.deepEqual(keys('view', {}), ['cfg.s.panelOff', 'cfg.s.providersAll', 'cfg.s.egressOff'])
  assert.deepEqual(groupSummary('view', { showPanel: true, excludeProviders: ['x'] }), [{ key: 'cfg.s.panel' }, { key: 'cfg.s.providersSome', params: { n: 1 } }, { key: 'cfg.s.egressOff', off: true }])
  // egress targets are part of the folded summary: a page that looks off must not hide a live one (docs/adr/0042)
  assert.deepEqual(keys('view', { egressHosts: ['a.example:8008'] }), ['cfg.s.panelOff', 'cfg.s.providersAll', 'cfg.s.egress'])
  // the count is of hosts, not of what was typed: a pasted URL and a default
  // port name the same target, so the page must not claim two
  assert.equal(groupSummary('view', { egressHosts: ['https://a.example/x', 'a.example:443', 'a.example'] }).at(-1)?.params?.n, 1)
  // the master switch turns the whole path off, and the view group says so
  assert.deepEqual(keys('view', { enabled: false, egressHosts: ['a.example'] }), ['cfg.s.panelOff', 'cfg.s.providersAll', 'cfg.s.egressInert'])
})

test('two-column fields pair up, so no group leaves a half row empty', () => {
  for (const g of GROUPS) {
    let run = 0
    for (const f of FIELDS.filter((x) => x.group === g)) {
      if (f.half) run++
      else {
        assert.equal(run % 2, 0, `${g} before ${f.key}`)
        run = 0
      }
    }
    assert.equal(run % 2, 0, g)
  }
})

const field = (k: FieldSpec['key']): FieldSpec => FIELDS.find((f) => f.key === k) as FieldSpec

test('changes exposing real values, weakening the guard or deleting data require confirmation', () => {
  const risky = FIELDS.filter((f) => f.risk).map((f) => `${f.key}:${f.risk}`)
  assert.deepEqual(risky.sort(), ['allow:send', 'egressHosts:send', 'egressNonJson:send', 'egressPersonal:send', 'enabled:send', 'excludeProviders:send', 'keepDays:delete', 'maskKeys:send', 'personal:send', 'record:delete', 'restoreLog:log', 'restoreTools:tools', 'secrets:send', 'toolGuard:guard', 'vendorView:delete', 'words:send'])
  // a switch only when turned off, from its default too
  assert.deepEqual(riskOf(field('enabled'), undefined, false), { risk: 'send' })
  assert.equal(riskOf(field('enabled'), false, true), undefined)
  assert.equal(riskOf(field('personal'), undefined, true), undefined)
  assert.deepEqual(riskOf(field('vendorView'), true, false), { risk: 'delete' })
  assert.equal(riskOf(field('shape'), true, false), undefined)
  // restoreLog costs when turned on: the real values go into the session log (docs/adr/0003)
  assert.deepEqual(riskOf(field('restoreLog'), undefined, true), { risk: 'log' })
  assert.deepEqual(riskOf(field('restoreLog'), false, true), { risk: 'log' })
  assert.equal(riskOf(field('restoreLog'), undefined, false), undefined)
  assert.equal(riskOf(field('restoreLog'), true, false), undefined)
  assert.deepEqual(riskOf(field('restoreTools'), false, true), { risk: 'tools' })
  assert.equal(riskOf(field('restoreTools'), undefined, true), undefined)
  assert.equal(riskOf(field('restoreTools'), true, false), undefined)
  assert.deepEqual(riskOf(field('toolGuard'), undefined, 'warn'), { risk: 'guard' })
  assert.deepEqual(riskOf(field('toolGuard'), 'block', 'off'), { risk: 'guard' })
  assert.deepEqual(riskOf(field('toolGuard'), 'warn', 'off'), { risk: 'guard' })
  assert.equal(riskOf(field('toolGuard'), 'off', 'warn'), undefined)
  assert.equal(riskOf(field('toolGuard'), 'warn', 'block'), undefined)
  assert.equal(riskOf(field('toolGuard'), 'off', 'off'), undefined)
  // a list or the provider choice only when it gains an entry, compared in any case
  assert.deepEqual(riskOf(field('allow'), ['a'], ['a', 'B']), { risk: 'send', added: ['B'] })
  assert.equal(riskOf(field('allow'), ['a', 'b'], ['a']), undefined)
  // an egress host taken out sends its content as it is from then on (docs/adr/0042)
  assert.deepEqual(riskOf(field('egressHosts'), ['a.example', 'b.example'], ['a.example']), { risk: 'send', removed: ['b.example'] })
  assert.equal(riskOf(field('egressHosts'), ['a.example'], ['a.example', 'b.example']), undefined)
  // a non-JSON body sent as it is reaches the store unmasked, so that one direction asks first
  assert.deepEqual(riskOf(field('egressNonJson'), 'block', 'pass'), { risk: 'send' })
  assert.equal(riskOf(field('egressNonJson'), 'pass', 'block'), undefined)
  assert.equal(riskOf(field('egressNonJson'), undefined, 'block'), undefined)
  assert.equal(riskOf(field('allow'), ['Ab'], ['ab']), undefined)
  assert.deepEqual(riskOf(field('excludeProviders'), [], ['openai']), { risk: 'send', added: ['openai'] })
  assert.equal(riskOf(field('excludeProviders'), ['openai'], []), undefined)
  assert.deepEqual(riskOf(field('words'), ['a', 'b'], ['b']), { risk: 'send', removed: ['a'] })
  assert.equal(riskOf(field('words'), ['a'], ['a', 'b']), undefined)
  assert.equal(riskOf(field('words'), ['a'], ['a']), undefined)
  // a count only when it gets smaller
  assert.deepEqual(riskOf(field('keepDays'), undefined, 7), { risk: 'delete', from: 30, to: 7 })
  assert.equal(riskOf(field('keepDays'), 7, 30), undefined)
})

/** A send whose answers the test hands out one at a time. */
function manual() {
  const calls: Array<{ path: string; value: unknown; followOn: boolean; answer(ok: boolean): void }> = []
  const send = (path: string, value: unknown, followOn: boolean) => new Promise<boolean>((answer) => calls.push({ path, value, followOn, answer }))
  return { calls, send }
}
const tick = () => new Promise((r) => setImmediate(r))

test('writes made while one is on its way wait, merge per field, and start from the latest value', async () => {
  const { calls, send } = manual()
  const states: QueueState[] = []
  const q = new WriteQueue(send, (s) => states.push(s))
  // two providers ticked quickly: the second tick starts from the first, not from the saved []
  const first = q.write('excludeProviders', toggleExcluded(q.latest('excludeProviders', []) as string[], 'a'))
  const second = q.write('excludeProviders', toggleExcluded(q.latest('excludeProviders', []) as string[], 'b'))
  const third = q.write('excludeProviders', toggleExcluded(q.latest('excludeProviders', []) as string[], 'c'))
  assert.equal(q.state.busy, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.value, ['a'])
  assert.equal(calls[0]?.followOn, false)
  assert.deepEqual(q.latest('excludeProviders', []), ['a', 'b', 'c'])
  calls[0]?.answer(true)
  await tick()
  // the two waiting writes of one field went as one, fenced by the latest revision
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]?.value, ['a', 'b', 'c'])
  assert.equal(calls[1]?.followOn, true)
  calls[1]?.answer(true)
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true])
  assert.deepEqual(q.state, { busy: false, failed: false })
  assert.deepEqual(q.latest('excludeProviders', ['saved']), ['saved'])
  assert.deepEqual(states.at(-1), { busy: false, failed: false })
})

test('a write the host refuses drops the ones queued behind it and says so', async () => {
  const { calls, send } = manual()
  const q = new WriteQueue(send)
  const a = q.write('enabled', false)
  const b = q.write('words', ['x'])
  calls[0]?.answer(false)
  assert.deepEqual(await Promise.all([a, b]), [false, false])
  assert.equal(calls.length, 1)
  assert.deepEqual(q.state, { busy: false, failed: true })
  // the next write clears the failure and goes first in its own run
  const c = q.write('enabled', false)
  assert.equal(q.state.failed, false)
  assert.equal(calls[1]?.followOn, false)
  calls[1]?.answer(true)
  assert.equal(await c, true)
})

test('a write that throws counts as refused', async () => {
  const q = new WriteQueue(() => Promise.reject(new Error('wire')))
  assert.equal(await q.write('enabled', true), false)
  assert.equal(q.state.failed, true)
})
