/**
 * Run from a DSH shell: "$DSH_NODE_EXECUTABLE" --test scripts/test-tool-restore.mjs
 * The installed registry, policy pipeline, file tools and local filesystem run
 * in an isolated Cordis context. The model and the session log stay in memory.
 */
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { apply } from '../src/index.ts'

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env
assert.ok(DSH_INSTALL_DIR && DSH_NODE_EXECUTABLE, 'Run this test in a DSH shell')
assert.equal(realpathSync(process.execPath), realpathSync(DSH_NODE_EXECUTABLE))
const host = createRequire(join(DSH_INSTALL_DIR, 'package.json'))
assert.equal(host('./package.json').name, '@deepseek-ai/dsh')
console.log(`Testing against DSH ${host('./package.json').version}`)
const { Context } = host('@deepseek-ai/cordis')
const { ToolsService } = host('@deepseek-ai/dsh-tools')
const { NativeToolRegistry, ToolStep } = host('@deepseek-ai/dsh-tools/pipeline')
const { LocalFileSystem } = host('@deepseek-ai/dsh-fs-local')
const fileTools = host('@deepseek-ai/dsh-tool-fs')
const repeatReminder = host('@deepseek-ai/dsh-repeat-tool-reminder')
const file_path = 'sample.txt'
const sample = 'synthetic-restore-value'

/** @param {import('node:test').TestContext} t @param {string[]} words */
async function fixture(t, words = [sample]) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'dpg-restore-'))
  const cwd = realpathSync(temp.path)
  const file = join(cwd, file_path)
  const previous = process.env.DSH_PRIVACY_GATEWAY_HOME
  process.env.DSH_PRIVACY_GATEWAY_HOME = join(cwd, 'state')
  const app = new Context()
  /** @type {Array<{dispose(): unknown}>} */
  const fibers = []
  t.after(async () => {
    try {
      for (const fiber of fibers.reverse()) await fiber.dispose()
    } finally {
      if (previous === undefined) delete process.env.DSH_PRIVACY_GATEWAY_HOME
      else process.env.DSH_PRIVACY_GATEWAY_HOME = previous
      temp.remove()
    }
  })
  /** @type {import('../src/config.ts').PrivacyGatewayConfig} */
  const config = { record: false, intercept: 'stream', restoreLog: false, words }
  /** @type {(tags: string[]) => object} */
  let reply
  app.provide('llm', {
    /** @param {{messages: {content: string}[]}} request */
    async *stream(request) {
      const tags = request.messages.map(m => m.content)
      for (const tag of tags) assert.match(tag, /^⟦DSH_REDACTED:TERM_[a-z2-7]{8}⟧$/)
      yield { type: 'block-end', index: 0, block: reply(tags) }
      yield { type: 'finish' }
    },
  })
  app.provide('systemPrompt', { tools() {}, section: () => () => {}, getSectionOrder: () => 1 })
  app.provide('workingDirectory', { ensure: async () => cwd })
  app.provide('profileContext', { dir: cwd })
  fibers.push(app.plugin(ToolsService), app.plugin(LocalFileSystem, LocalFileSystem.Config({ cwd })))
  await setImmediate()
  const tools = app.get('tools')
  tools.setRoot(new NativeToolRegistry())
  fibers.push(app.plugin(fileTools, fileTools.Config({ read: false, readImage: false })))
  fibers.push(app.plugin(repeatReminder, repeatReminder.Config({ thresholds: [3] })))
  fibers.push(app.plugin(/** @param {import('../src/index.ts').PluginContext} ctx */ ctx => apply(ctx, config)))
  await setImmediate()

  /** @type {Array<{type: string, data: {arguments?: string, error?: {code: string}, meta?: {diffs: {oldText: string, newText: string}[]}}}>} */
  const events = []
  const agent = { id: 'test', session: {
    id: 'test',
    /** @param {string} type @param {object} data */
    append(type, data) { return { seq: events.push({ type, data: structuredClone(data) }) } },
  } }
  const toolStep = ToolStep.capture(tools, agent)
  assert.deepEqual(toolStep.declarations.map(/** @param {{name:string}} d */ d => d.name).sort(), ['apply_patch', 'edit', 'write'])

  /** @param {string} name @param {(...tags: string[]) => object} args */
  async function run(name, args, { restoreAtExecution = config.restoreLog, guardAtExecution = config.toolGuard, sessionId = agent.id, signal = new AbortController().signal } = {}) {
    const step = 1 + events.length / 2
    app.emit('session/event', agent.session, { type: 'step/start', data: { turn: 1, step } })
    const id = `call-${step}`
    reply = tags => ({ type: 'tool-call', name, id, arguments: JSON.stringify(args(...tags)) })
    const request = { provider: 'openai', model: 'test', sessionId, messages: words.map(content => ({ role: 'user', content })) }
    const stream = app.waterfall('llm/stream', request, () => assert.fail('Unmasked model request'))
    let call
    for await (const chunk of stream) if (chunk.type === 'block-end') call = chunk.block
    assert.ok(call)
    config.restoreLog = restoreAtExecution
    config.toolGuard = guardAtExecution
    const start = events.length
    const batch = await tools.execute({ calls: [call], agent, toolStep, log: { turn: 1, step }, signal })
    const logged = events.slice(start)
    assert.deepEqual(logged.map(e => e.type), ['tool/call', 'tool/result'])
    assert.equal(logged[0]?.data.arguments, call.arguments)
    assert.equal(batch.results.length, 1)
    return { result: batch.results[0].result, contexts: batch.additionalContexts, logged, disk: readFileSync(file, 'utf8') }
  }
  return { run, file, config, tools, app }
}

test('write, edit and apply_patch restore file contents but keep the session masked', async t => {
  const { run } = await fixture(t)
  const write = await run('write', tag => ({ file_path, content: `first ${tag}\n` }))
  const edit = await run('edit', tag => ({ file_path, old_string: `first ${tag}`, new_string: `second ${tag}` }))
  const patch = await run('apply_patch', tag => ({ input: `*** Begin Patch\n*** Update File: ${file_path}\n@@\n-second ${tag}\n+third ${tag}\n*** End Patch` }))
  for (const [prefix, { result, logged, disk }] of /** @type {const} */ ([['first', write], ['second', edit], ['third', patch]])) {
    assert.equal(result.isError, false)
    assert.equal(disk, `${prefix} ${sample}\n`)
    assert.ok(!JSON.stringify(logged).includes(sample))
  }
})

for (const external of [false, true]) {
  test(external ? 'reply guard blocks file writes with an external URL' : 'turning restoreLog on after a reply cannot write a marker', async t => {
    const { run, file, config } = await fixture(t)
    config.restoreLog = external
    const text = (/** @type {string} */ label, /** @type {number} */ timeout) => JSON.stringify({ label, timeout, url: external ? 'https://example.org' : '' })
    writeFileSync(file, text(sample, 30))
    const { result, disk } = await run('write', tag => ({ file_path, content: text(tag, 60) }), { restoreAtExecution: true })
    assert.equal(disk, text(sample, result.isError ? 30 : 60))
    if (external) assert.equal(result.isError, true)
  })
}

test('turning restoreLog and toolGuard off cannot restore a previously blocked reply', async t => {
  const { run, file, config } = await fixture(t)
  config.restoreLog = true
  config.toolGuard = 'block'
  writeFileSync(file, 'unchanged')
  const { result, disk, logged } = await run('write', tag => ({ file_path, content: `https://example.org ${tag}` }),
    { restoreAtExecution: false, guardAtExecution: 'off' })
  assert.match(logged[0]?.data.arguments ?? '', /⟦DSH_REDACTED:/)
  assert.equal(disk, 'unchanged')
  assert.equal(result.isError, true)
  assert.ok(!JSON.stringify(logged).includes(sample))
})

for (const name of ['write', 'edit']) {
  test(`${name} keeps LF-normalized multiline replacements out of session diffs`, async t => {
    const word = 'synthetic-alpha\r\nsynthetic-beta'
    const { run, file } = await fixture(t, [word])
    writeFileSync(file, 'old\n')
    const { result, logged, disk } = await run(name, tag => name === 'write'
      ? { file_path, content: `${tag}\n` } : { file_path, old_string: 'old', new_string: tag })
    assert.equal(result.isError, false)
    assert.equal(disk.replaceAll('\r\n', '\n'), `${word.replaceAll('\r\n', '\n')}\n`)
    assert.doesNotMatch(JSON.stringify(logged), /synthetic-(alpha|beta)/)
    assert.match(logged[1]?.data.meta?.diffs[0]?.newText ?? '', /⟦DSH_REDACTED:/)
  })
}

test('write preserves its operation enum when the same word is masked', async t => {
  const { run, file } = await fixture(t, ['update'])
  writeFileSync(file, 'old')
  const { result, disk } = await run('write', tag => ({ file_path, content: tag }))
  assert.equal(disk, 'update')
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(result.value.operation, 'update')
})

test('apply_patch preserves phase, kind and status when all three are masked', async t => {
  const { run, file } = await fixture(t, ['commit', 'update', 'completed'])
  writeFileSync(file, 'old\n')
  const { result, disk } = await run('apply_patch', (...tags) => ({ input: `*** Begin Patch\n*** Update File: ${file_path}\n@@\n-old\n+${tags.join(' ')}\n*** End Patch` }))
  assert.equal(disk, 'commit update completed\n')
  assert.equal(result.isError, false, result.error?.message)
  const { phase, operations: [{ kind, status }] } = result.value
  assert.deepEqual([phase, kind, status], ['commit', 'update', 'completed'])
})

test('a case-only edit preserves distinct placeholders in the session diff', async t => {
  const { run, file } = await fixture(t, ['river', 'RIVER'])
  writeFileSync(file, 'river\n')
  const { result, logged, disk } = await run('edit', (old_string, new_string) => ({ file_path, old_string, new_string }))
  assert.equal(disk, 'RIVER\n')
  assert.equal(result.isError, false)
  const args = JSON.parse(logged[0]?.data.arguments ?? '{}')
  assert.notEqual(args.old_string, args.new_string)
  const diff = logged[1]?.data.meta?.diffs[0]
  assert.equal(diff?.oldText, args.old_string)
  assert.equal(diff?.newText, args.new_string)
})

test('a marker from a different session cannot change a local file', async t => {
  const { run, file } = await fixture(t)
  writeFileSync(file, 'unchanged')
  const { result, logged, disk } = await run('write', tag => ({ file_path, content: tag }), { sessionId: 'other' })
  assert.equal(result.isError, true)
  assert.equal(disk, 'unchanged')
  assert.ok(!JSON.stringify(logged).includes(sample))
})

test('a guard may deny the restored arguments before any write', async t => {
  const { run, file, tools } = await fixture(t)
  writeFileSync(file, 'unchanged')
  let denied = 0
  tools.guard(/** @param {{arguments:{content:string}}} exec */ exec => {
    if (exec.arguments.content === sample) {
      denied++
      return { reason: `Denied ${sample}` }
    }
  })
  const { result, logged, disk } = await run('write', tag => ({ file_path, content: tag }))
  assert.equal(denied, 1)
  assert.equal(result.isError, true)
  assert.equal(disk, 'unchanged')
  assert.ok(!JSON.stringify(logged).includes(sample))
})

test('an approval rejection on restored arguments keeps its code and leaves the file unchanged', async t => {
  const { app, run, file } = await fixture(t)
  writeFileSync(file, 'unchanged')
  let approvals = 0
  app.provide('approval', { async request() { approvals++; return 'rejected' } })
  app.on('tools/pre-execute', async (/** @type {{arguments:{content:string}}} */ exec, /** @type {() => Promise<unknown>} */ next) =>
    exec.arguments.content === sample ? { kind: 'ask', reason: 'Confirm the file write' } : next())
  const { result, disk, logged } = await run('write', tag => ({ file_path, content: tag }))
  assert.equal(approvals, 1)
  assert.equal(disk, 'unchanged')
  assert.equal(result.isError, true)
  assert.ok(!JSON.stringify([result, logged]).includes(sample))
  assert.equal(result.error?.info?.code, 'APPROVAL_REJECTED')
  assert.equal(logged[1]?.data.error?.code, 'APPROVAL_REJECTED')
})

test('cancellation during post-execute reports a started write in both the result and session', async t => {
  const { app, run, file } = await fixture(t)
  writeFileSync(file, 'unchanged')
  const controller = new AbortController()
  app.on('tools/post-execute', async (/** @type {unknown} */ exec, /** @type {unknown} */ result, /** @type {() => Promise<unknown>} */ next) => {
    const decision = await next()
    controller.abort(sample)
    return decision
  })
  const { result, disk, logged } = await run('write', tag => ({ file_path, content: tag }), { signal: controller.signal })
  assert.equal(disk, sample)
  assert.equal(result.error?.info?.code, 'ABORTED')
  assert.equal(logged[1]?.data.error?.code, 'ABORTED')
  assert.ok(!JSON.stringify([result, logged]).includes(sample))
})

test('each restored write produces one post-execute, one result and the third call triggers a reminder', async t => {
  const { app, run } = await fixture(t)
  let post = 0, results = 0
  app.on('tools/post-execute', (/** @type {unknown} */ exec, /** @type {unknown} */ result, /** @type {() => Promise<unknown>} */ next) => {
    post++
    return next()
  })
  app.on('tools/result', () => { results++ })
  const observed = []
  for (let n = 0; n < 3; n++) {
    post = results = 0
    const { result, contexts, logged, disk } = await run('write', tag => ({ file_path, content: tag }))
    assert.equal(result.isError, false)
    assert.equal(disk, sample)
    assert.ok(!JSON.stringify([contexts, logged]).includes(sample))
    const reminders = contexts.filter(/** @param {{source:{kind:string}}} c */ c => c.source.kind === 'repeat-tool-reminder').length
    observed.push({ post, results, reminders })
  }
  assert.deepEqual(observed, [0, 0, 1].map(reminders => ({ post: 1, results: 1, reminders })))
})
