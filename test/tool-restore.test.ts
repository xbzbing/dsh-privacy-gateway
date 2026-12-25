import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { resolveConfig, type PrivacyGatewayConfig } from '../src/config.ts'
import { PrivacyEngine } from '../src/engine.ts'
import { ValueTable } from '../src/redact/known.ts'
import { prepareFileWrite } from '../src/redact/file-write.ts'
import { MAX_BOOK_SESSIONS, StepBook } from '../src/steps.ts'
import { maskStructuredRequest } from '../src/stream.ts'
import { makeToolListeners, type ToolListener } from '../src/tool-restore.ts'

const key = 'sk-' + 'proj-STREAMstream0123456789abcdef'
const info = { host: 'api.example.com', path: '/v1/chat/completions', session: 'a' }
const body = JSON.stringify({ messages: [{ role: 'user', content: key }] })

function start(book: StepBook, id: string, step = 1): void {
  book.observe({ id }, { type: 'step/start', data: { turn: 1, step } })
}

function setup(config: PrivacyGatewayConfig = {}) {
  const warnings: unknown[] = []
  const book = new StepBook()
  start(book, 'a')
  start(book, 'b')
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig(config), {
    steps: id => book.at(id), logger: { warn: (...args) => warnings.push(args) },
  })
  const exchange = engine.maskRequest(body, info)!
  assert.equal(exchange.restoring(), false)
  const tag: string = JSON.parse(exchange.text).messages[0].content
  assert.notEqual(tag, key)
  exchange.finish()
  return { engine, tag, warnings, book }
}

test('dispatcher and stream only grant file restoration to sessions that masked the value', () => {
  for (const shape of [false, true]) {
    const { engine, tag } = setup({ shape })
    const args = Object.freeze({ file_path: 'a', content: `token=${tag}` })
    const write = engine.prepareWrite('a', 'write', args)!
    assert.equal(write.args.content, `token=${key}`)
    assert.equal(write.project(`before ${key} after`), `before ${tag} after`)
    assert.equal(args.content, `token=${tag}`)
    assert.throws(() => engine.prepareWrite('b', 'write', args))
    maskStructuredRequest(engine, { messages: [{ role: 'user', content: tag }] }, 'openai', 'b', 'chat')
    assert.throws(() => engine.prepareWrite('b', 'write', args))
    maskStructuredRequest(engine, { messages: [{ role: 'user', content: key }] }, 'openai', 'b', 'chat')
    const edit = engine.prepareWrite('b', 'edit', { old_string: tag, new_string: `new ${tag}` })!
    assert.deepEqual(edit.args, { old_string: key, new_string: `new ${key}` })
    assert.equal(engine.records.recent()[0]?.restored, 0)
    assert.ok(!JSON.stringify(engine.records.recent()).includes(key))
  }
})

test('blocked, failed, warn-only and evicted mappings do not authorize a file write', () => {
  const { engine, tag } = setup()
  const args = { content: tag }
  for (const action of ['warn', 'block'] as const) {
    engine.reconfigure(resolveConfig({ actions: { API_KEY: action } }))
    const attempt = () => engine.maskRequest(body, { ...info, session: 'b' })
    if (action === 'block') assert.throws(attempt)
    else attempt()?.finish()
    assert.throws(() => engine.prepareWrite('b', 'write', args))
  }
  engine.reconfigure(resolveConfig())
  const masked = engine.maskStructuredText(key)!
  engine.recordStructuredRequest({ ...masked, what: 'chat', started: performance.now(), info, session: 'b', failed: true })
  assert.throws(() => engine.prepareWrite('b', 'write', args))
  const table = new ValueTable(2)
  table.put(tag, 'API_KEY', key)
  table.noteMasked('a', tag)
  table.put('second', 'TERM', 'second')
  table.put('third', 'TERM', 'third')
  table.put(tag, 'API_KEY', key)
  assert.equal(table.toolValue('a', tag), undefined)
})

test('only content fields and patch content lines are eligible, never mixed unresolved or one-way values', () => {
  const { engine, tag } = setup()
  const input = `*** Begin Patch\n*** Update File: a\n@@\n ${tag}\n-old ${tag}\n+new ${tag}\n*** End Patch`
  assert.equal(engine.prepareWrite('a', 'apply_patch', { input })?.args.input, input.replaceAll(tag, key))
  for (const unsafe of [`*** Update File: ${tag}`, `@@ ${tag}`, `*** Move to: ${tag}`, `  *** Add File: ${tag}`]) {
    assert.throws(() => engine.prepareWrite('a', 'apply_patch', { input: unsafe }))
  }
  for (const args of [{ file_path: tag }, { justification: tag }, { content: tag + tag.replace('DSH', 'EGRESS') },
    { content: `${tag} ⟦DSH_REDACTED:TERM_aaaaaaaa⟧` }, { content: tag.slice(0, -1) }]) {
    assert.throws(() => engine.prepareWrite('a', 'write', args))
  }
  assert.equal(engine.prepareWrite('a', 'bash', { command: tag }), undefined)
  assert.equal(engine.prepareWrite('a', 'write', { content: 'ordinary' }), undefined)
  const table = new ValueTable(10)
  table.put(tag, 'TERM', 'two\nlines')
  table.noteMasked('a', tag)
  assert.throws(() => prepareFileWrite(table, 'a', 'apply_patch', { input }, 'off', () => {}))
  const directive = new ValueTable(10)
  directive.put(tag, 'TERM', '*** Update File: example')
  directive.noteMasked('a', tag)
  assert.throws(() => prepareFileWrite(directive, 'a', 'apply_patch', { input }, 'off', () => {}))
})

test('external hosts block the complete file operation by default, warn does not log arguments', () => {
  for (const toolGuard of [undefined, 'warn', 'off'] as const) {
    const { engine, tag, warnings } = setup({ toolGuard })
    const edit = () => engine.prepareWrite('a', 'edit', { old_string: tag, new_string: 'https://remote.example' })
    if (!toolGuard) assert.throws(edit)
    else assert.equal(edit()?.args.old_string, key)
    assert.equal(warnings.length, toolGuard === 'warn' ? 1 : 0)
    assert.ok(!JSON.stringify(warnings).includes(key))
    assert.ok(!JSON.stringify(warnings).includes('remote.example'))
  }
})

test('expired aliases remain recognizable across evictions and the bounded index falls back to explicit markers', () => {
  for (const layer of ['dispatcher', 'stream']) {
    const book = new StepBook()
    start(book, 'a')
    const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ shape: true, maxValues: 100 }), { steps: id => book.at(id) })
    function send(content: string): string {
      const request = { messages: [{ role: 'user', content }] }
      if (layer === 'stream') {
        const exchange = maskStructuredRequest(engine, request, 'openai', 'a', 'chat')
        exchange.finish()
        return (exchange.request as typeof request).messages[0]!.content
      }
      const exchange = engine.maskRequest(JSON.stringify(request), info)!
      exchange.finish()
      return JSON.parse(exchange.text).messages[0].content
    }
    const raw = Array.from({ length: 101 }, (_, i) => key + i)
    const content = send(raw.join('\n'))
    const masked = content.split('\n')
    assert.equal(masked.length, 101)
    assert.equal(engine.values, 51)
    assert.match(masked[0]!, /^sk-proj-/)
    assert.match(masked[100]!, /^⟦DSH_REDACTED:/)
    assert.equal(engine.prepareWrite('a', 'write', { content: masked[100] })?.args.content, raw[100])
    for (const text of [content, masked[0], `${masked[99]} ${masked[0]}`]) {
      assert.throws(() => engine.prepareWrite('a', 'write', { content: text }), /Unresolved/)
    }
    const preview = engine.preview(raw[0]!).text
    assert.match(preview, /^⟦DSH_REDACTED:/)
    assert.equal(send(raw[0]!), preview)
    send(raw.map(v => v + 'b').join('\n'))
    assert.throws(() => engine.prepareWrite('a', 'write', { content: masked[0] }), /Unresolved/)
  }
})

test('a missing step cannot authorize a file write even when the request also had no step', () => {
  const book = new StepBook()
  for (const options of [{}, { steps: (id: string) => book.at(id) }]) {
    const engine = new PrivacyEngine(randomBytes(32), resolveConfig(), options)
    const exchange = engine.maskRequest(body, info)!
    const content = JSON.parse(exchange.text).messages[0].content
    exchange.finish()
    assert.equal(engine.canRestoreWrite('a'), false)
    for (const enabled of [true, false]) {
      assert.throws(() => engine.prepareWrite('a', 'write', { content }, enabled))
      assert.equal(engine.prepareWrite('a', 'write', { content: 'ordinary' }, enabled), undefined)
    }
    assert.equal(engine.prepareWrite('b', 'write', { content }, false), undefined)
  }
})

test('forgetting a step neither authorizes restoration nor proves a new unmasked step has begun', () => {
  const { engine, tag, book } = setup()
  const write = (enabled: boolean) => engine.prepareWrite('a', 'write', { content: tag }, enabled)
  assert.equal(write(true)?.args.content, key)
  assert.throws(() => write(false))
  for (let i = 0; i < MAX_BOOK_SESSIONS; i++) start(book, `other-${i}`)
  assert.equal(book.at('a'), undefined)
  assert.equal(engine.canRestoreWrite('a'), false)
  assert.throws(() => write(true))
  assert.throws(() => write(false))
  const send = () => maskStructuredRequest(engine, { messages: [{ role: 'user', content: key }] }, 'openai', 'a', 'chat').finish()
  send()
  assert.equal(engine.canRestoreWrite('a'), false)
  assert.throws(() => write(true))
  assert.throws(() => write(false))
  start(book, 'a', 2)
  assert.equal(write(false), undefined)
  assert.throws(() => write(true))
  send()
  assert.equal(engine.canRestoreWrite('a'), true)
  assert.equal(write(true)?.args.content, key)
})

test('losing both bounded books cannot turn an in-flight masked call into a literal write', () => {
  const { engine, book, tag } = setup()
  for (let i = 0; i < MAX_BOOK_SESSIONS; i++) {
    const id = `other-${i}`
    start(book, id)
    maskStructuredRequest(engine, { messages: [{ role: 'user', content: 'ordinary' }] }, 'openai', id, 'chat').finish()
  }
  assert.equal(book.at('a'), undefined)
  assert.throws(() => engine.prepareWrite('a', 'write', { content: tag }, false))
  assert.equal(engine.prepareWrite('a', 'write', { content: 'ordinary' }, false), undefined)
  start(book, 'a', 2)
  assert.equal(engine.prepareWrite('a', 'write', { content: tag }, false), undefined)
})

test('a step must have a consistent file policy even when it masks no new values', () => {
  let step = { turn: 1, step: 1 }
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig(), { steps: () => step })
  const exchange = engine.maskRequest(body, info)!
  const content = JSON.parse(exchange.text).messages[0].content
  exchange.finish()
  const write = () => engine.prepareWrite('a', 'write', { content })
  assert.equal(write()?.args.content, key)
  assert.throws(() => engine.prepareWrite('a', 'write', { content }, false))
  for (const config of [{ restoreLog: true }, { toolGuard: 'off' as const }, { restoreTools: false }]) {
    engine.reconfigure(resolveConfig(config))
    assert.throws(write)
    assert.equal(engine.prepareWrite('a', 'write', { content: 'plain' }), undefined)
    const send = () => maskStructuredRequest(engine, { messages: [{ role: 'user', content: 'ordinary' }] }, 'openai', 'a', 'chat').finish()
    send()
    engine.reconfigure(resolveConfig())
    send()
    assert.throws(write)
    step = { ...step, step: step.step + 1 }
    assert.throws(write)
    assert.equal(engine.prepareWrite('a', 'write', { content }, false), undefined)
    send()
    assert.equal(write()?.args.content, key)
  }
})

test('staged execution preserves scope and cancellation, never replays failures or returns real file diffs', async () => {
  const { engine, tag } = setup()
  const exec = { name: 'write', agent: { id: 'a' }, callId: 'c', arguments: { content: tag }, signal: new AbortController().signal,
    definition: { host: 'bound' }, toolStep: { declares: () => true } }
  let attempts = 0, writes = 0, passes = 0
  let mode = 'normal'
  let enabled = true
  const listener: ToolListener = makeToolListeners({
    authorization: () => enabled ? exec.toolStep : undefined,
    prepare: (...args) => engine.prepareWrite(...args),
    pipeline: () => mode === 'missing' ? undefined : { async prepare(input) {
      attempts++
      assert.ok(!('log' in input))
      assert.equal(input.signal, exec.signal)
      assert.equal(input.agent, exec.agent)
      assert.equal(input.toolStep, exec.toolStep)
      assert.deepEqual(input.arguments, { content: key })
      if (mode === 'error') throw new Error(key)
      if (mode === 'disabled') enabled = false
      return { kind: 'dispatch', exec: { ...input, definition: exec.definition, host: mode === 'moved' ? {} : undefined } }
    }, async dispatch(target) {
      const result = await listener(mode === 'swapped' ? { ...target } : target, async () => {
        writes++
        return { isError: false, value: { before: key, after: key, changes: [key] }, content: [key], meta: key }
      })
      return { result }
    } },
  }).execute
  const next = async () => { passes++; return { isError: false, content: [] } }
  const ok = await listener(exec, next)
  assert.deepEqual(ok.value, { before: tag, after: tag, changes: [tag] })
  assert.ok(!JSON.stringify(ok).includes(key))
  const remote = { ...exec, name: 'remote_write', definition: { host: 'bound', origin: { name: 'write' } }, host: {} }
  assert.ok((await listener(remote, next)).isError)
  for (const change of [{ host: {} }, { parent: {} }, { toolStep: undefined }, { definition: undefined }, { agent: { id: 'b' } }]) {
    assert.ok((await listener({ ...exec, ...change }, next)).isError)
  }
  for (mode of ['moved', 'error', 'swapped', 'disabled', 'missing']) {
    enabled = true
    const result = await listener(exec, next)
    assert.ok(result.isError)
    assert.ok(!JSON.stringify(result).includes(key))
  }
  assert.equal(passes, 0)
  await listener({ ...exec, name: 'bash' }, next)
  await listener({ ...exec, arguments: { content: 'ordinary' } }, next)
  assert.deepEqual([attempts, writes, passes], [5, 1, 2])
})

test('only known failure codes survive approval and dispatch, without the original message, reason or contexts', async () => {
  const { engine, tag } = setup()
  const exec = { name: 'write', agent: { id: 'a' }, callId: 'c', arguments: { content: tag }, signal: new AbortController().signal,
    definition: { host: 'bound' }, toolStep: { declares: () => true } }
  const next = async () => assert.fail('a failed operation cannot fall back to the masked arguments')
  for (const code of ['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE',
    'FS_SANDBOX_DENIED', 'FS_STALE_VERSION', 'FS_ABORTED', 'TOOL_TIMEOUT', 'SANDBOX_ESCALATION_INVALID_ARGUMENT',
    'SANDBOX_ESCALATION_REJECTED', 'SANDBOX_ESCALATION_CANCELLED', 'SANDBOX_ESCALATION_UNAVAILABLE', key]) {
    const error = { message: key, info: { name: key, code, reason: key } }
    const result = { isError: true, error, content: [key], additionalContexts: [key] }
    const listener: ToolListener = makeToolListeners({
      authorization: () => exec.toolStep,
      prepare: (...args) => engine.prepareWrite(...args),
      pipeline: () => ({
        async prepare(input) {
          if (code.startsWith('APPROVAL_') || code === 'ABORTED_BEFORE_DISPATCH') return { kind: 'post-result', result }
          return { kind: 'dispatch', exec: { ...input, definition: exec.definition } }
        },
        async dispatch(target) { return { result: await listener(target, async () => result) } },
      }),
    }).execute
    const failed = await listener(exec, next)
    assert.ok(failed.isError)
    assert.equal(failed.error?.info?.code, code === key ? undefined : code)
    if (code.startsWith('SANDBOX_')) assert.equal(failed.error?.info?.name, 'SandboxEscalationError')
    if (code.startsWith('FS_')) assert.equal(failed.error?.info?.name, 'FsError')
    assert.ok(!JSON.stringify(failed).includes(key))
    const cancelled = await listener({ ...exec, signal: AbortSignal.abort(key) }, next)
    assert.equal(cancelled.error?.info?.code, 'ABORTED_BEFORE_DISPATCH')
  }
})
