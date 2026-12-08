import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'

import { currentSession, inModelCall } from '../src/providers.ts'

import { apply } from '../src/index.ts'

const KEY = 'sk-' + 'proj-MOUNTmount0123456789abcdefgh'

/**
 * The settings card's Remote service is mounted by `ctx.plugin` on a child
 * fiber, so a failure there never reaches the plugin's own try/catch: the
 * gateway keeps working while every `/api/privacyGateway/*` call answers 404.
 * That happened with `@deepseek-ai/dsh-typert-protocol` 0.2.2-alpha.2, which
 * reads `ctx.root` as a property and throws on cordis 4.2
 * (`cannot get property "root" without inject`), so this mounts against a real
 * Cordis context and asks the service for an overview.
 */
test('the settings card service mounts under a real cordis context', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-mount-'))
  const previous = process.env.DSH_PRIVACY_GATEWAY_HOME
  process.env.DSH_PRIVACY_GATEWAY_HOME = join(dir, 'state')
  try {
    const app = new Context()
    // what the loader gives a plugin entry: the profile it runs from
    app.provide('profileContext', { dir: join(dir, 'profile') })
    app.plugin((ctx) => {
      apply(ctx as never, { record: false, restoreLog: false })
    })
    // a child fiber applies on its own turn
    await new Promise((resolve) => setTimeout(resolve, 20))
    const service = app.get('privacyGateway') as
      | { overview(request: { limit: number; session?: string }): Promise<{ intercept?: string; active: boolean; outbound?: { requests: number; hosts: unknown[] } }> }
      | undefined
    assert.ok(service, 'the Remote service is mounted; a dependency mismatch here makes every /api/privacyGateway call answer 404')
    const overview = await service.overview({ limit: 1 })
    assert.equal(overview.intercept, 'dispatcher', 'the overview says which half runs (docs/adr/0040)')
    assert.equal(typeof overview.active, 'boolean')
    // the outbound list a restarted process starts with: counted, empty, and
    // one per reader — the process's own, and a session's own (docs/adr/0043)
    assert.equal(overview.outbound?.requests, 0)
    assert.deepEqual(overview.outbound?.hosts, [])
    const scoped = await service.overview({ limit: 1, session: 's1' })
    assert.equal(scoped.outbound?.requests, 0, 'a session tab shows its own list, not the process one')
    assert.deepEqual(scoped.outbound?.hosts, [])
  } finally {
    if (previous === undefined) delete process.env.DSH_PRIVACY_GATEWAY_HOME
    else process.env.DSH_PRIVACY_GATEWAY_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * The structured half has to run inside the same call context the dispatcher
 * half gives a request: an adapter's request is made while the call is being
 * read, and without the context it is neither a model call (the upgrade rule,
 * docs/adr/0032) nor one a session can be named in (docs/adr/0020, 0043). This
 * drives the real `llm/stream` waterfall the host dispatches, not a copy of the
 * wiring, so the test fails if `index.ts` stops wrapping the structured half.
 */
test('a structured call’s adapter request is counted as handed to the stream half, with its session', async () => {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'))
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`
  const dir = mkdtempSync(join(tmpdir(), 'pgw-stream-'))
  const previous = process.env.DSH_PRIVACY_GATEWAY_HOME
  process.env.DSH_PRIVACY_GATEWAY_HOME = join(dir, 'state')
  const before = getGlobalDispatcher()
  try {
    const app = new Context()
    app.provide('profileContext', { dir: join(dir, 'profile') })
    let inside: { call: boolean; session: string | undefined } | undefined
    app.provide('llm', {
      stream: () => {
        inside = { call: inModelCall(), session: currentSession() }
        return (async function* () {
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }) })
          yield await res.text()
        })()
      },
    })
    const fiber = app.plugin((ctx) => {
      apply(ctx as never, { record: false, intercept: 'stream' })
    })
    // a child fiber applies on its own turn
    await new Promise((resolve) => setTimeout(resolve, 20))
    const service = app.get('privacyGateway') as
      | { overview(request: { limit: number; session?: string }): Promise<{ outbound?: { requests: number; hosts: Array<{ verdicts: Record<string, number> }> } }> }
      | undefined
    assert.ok(service, 'the Remote service is mounted')
    // a body the structured half actually rewrites, so the adapter's own call is the one that goes out
    const call = { provider: 'openai', model: 'm', sessionId: 's-out', messages: [{ role: 'user', content: `key ${KEY}` }] }
    let fellThrough = false
    const adapter = async function* () {
      fellThrough = true
      yield { type: 'text-delta', text: 'the adapter was called instead of the masked stream' }
    }
    const source = (app as unknown as { waterfall(name: string, ...args: unknown[]): AsyncIterable<unknown> }).waterfall('llm/stream', call, adapter)
    for await (const _ of source) void _
    assert.equal(fellThrough, false, 'a rewritten call goes out through the masked stream, not the raw one')
    assert.equal(bodies.length, 1, 'the masked call went out through the adapter once')
    assert.ok(inside, 'the structured half reached the adapter')
    assert.equal(inside.call, true, 'a request an adapter makes is a model call, or the upgrade rule cannot tell one apart (docs/adr/0032)')
    assert.equal(inside.session, 's-out', 'and the session is named, so its own tab has something to show')
    const all = await service.overview({ limit: 1 })
    assert.equal(all.outbound?.requests, 1)
    assert.equal(all.outbound?.hosts[0]?.verdicts.stream, 1, 'masked by the other half, not let out unmasked')
    assert.equal(all.outbound?.hosts[0]?.verdicts.passed, 0)
    const scoped = await service.overview({ limit: 1, session: 's-out' })
    assert.equal(scoped.outbound?.requests, 1, 'the session tab has its own share in this mode too')
    await (fiber as unknown as { dispose?(): unknown })?.dispose?.()
  } finally {
    setGlobalDispatcher(before)
    if (previous === undefined) delete process.env.DSH_PRIVACY_GATEWAY_HOME
    else process.env.DSH_PRIVACY_GATEWAY_HOME = previous
    rmSync(dir, { recursive: true, force: true })
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

/**
 * Both halves see an excluded provider's request: the structured listener
 * before it sends, and the dispatcher it passes through. The line that says
 * "this provider goes out unmasked" is said once for the process, whichever
 * half speaks first (docs/adr/0018).
 */
test('an excluded provider is named once, though both halves see its request', async () => {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'))
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`
  const dir = mkdtempSync(join(tmpdir(), 'pgw-warn-'))
  const previous = process.env.DSH_PRIVACY_GATEWAY_HOME
  process.env.DSH_PRIVACY_GATEWAY_HOME = join(dir, 'state')
  const before = getGlobalDispatcher()
  try {
    const app = new Context()
    app.provide('profileContext', { dir: join(dir, 'profile') })
    app.provide('llm', { stream: () => (async function* () { yield { type: 'text-delta', text: 'x' } })() })
    const fiber = app.plugin((ctx) => {
      apply(ctx as never, { record: false, intercept: 'stream', excludeProviders: ['excluded-one'] })
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const said: string[] = []
    const logger = (app as unknown as { logger: { warn(...a: unknown[]): void } }).logger
    const original = logger.warn.bind(logger)
    logger.warn = (...args: unknown[]) => {
      said.push(args.map(String).join(' '))
      original(...args)
    }
    const call = { provider: 'excluded-one', model: 'm', sessionId: 's-ex', messages: [{ role: 'user', content: `key ${KEY}` }] }
    let through = false
    const adapter = async function* () {
      through = true
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: `key ${KEY}` }] }) })
      yield await res.text()
    }
    const source = (app as unknown as { waterfall(name: string, ...args: unknown[]): AsyncIterable<unknown> }).waterfall('llm/stream', call, adapter)
    for await (const _ of source) void _
    assert.equal(through, true, 'an excluded provider goes as it came')
    assert.ok(bodies[0]?.includes(KEY), 'and the body is not masked')
    const named = said.filter((line) => line.includes('excludeProviders'))
    assert.equal(named.length, 1, `one line per provider, not one per half: ${named.length}`)
    assert.match(named[0] ?? '', /"excluded-one"/, 'and it names the provider as the host did')
    await (fiber as unknown as { dispose?(): unknown })?.dispose?.()
  } finally {
    setGlobalDispatcher(before)
    if (previous === undefined) delete process.env.DSH_PRIVACY_GATEWAY_HOME
    else process.env.DSH_PRIVACY_GATEWAY_HOME = previous
    rmSync(dir, { recursive: true, force: true })
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
