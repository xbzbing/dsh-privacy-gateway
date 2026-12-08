import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import zlib, { gzipSync } from 'node:zlib'

import { Agent, Dispatcher, Dispatcher1Wrapper, getGlobalDispatcher, request, setGlobalDispatcher } from 'undici'

import { defaults, resolveConfig } from '../src/config.ts'
import { installGateway, MaskingDispatcher, type InstalledGateway } from '../src/dispatcher.ts'
import { PrivacyEngine, type Exchange, type RedactionEngine, type RequestInfo } from '../src/engine.ts'
import { OutboundTracker } from '../src/outbound.ts'
import { asModelCall, currentSession, inModelCall, routeStream, makeSkip } from '../src/providers.ts'
import { makeStreamListener, type WireChunk, type WireRequest } from '../src/stream.ts'

const OPENAI = 'sk-' + 'proj-abcdEFGH1234ijklMNOP5678qrst'
const PLACEHOLDER = /⟦DSH_REDACTED:API_KEY_[a-z2-7]{8}⟧/

interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
  raw: Buffer
}

type Reply = (seen: Seen, res: ServerResponse) => unknown

/** A local origin that records each request and answers with `reply`. */
async function origin(reply: Reply) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw.toString('utf8'), raw }
      seen.push(s)
      void reply(s, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** Installs a gateway around `run`, then puts the global dispatcher back exactly as it was. */
async function withGateway(run: (g: InstalledGateway) => Promise<void>, engine: RedactionEngine = new PrivacyEngine(randomBytes(32), defaults), excludeHosts: string[] = [], outbound?: OutboundTracker) {
  const before = getGlobalDispatcher()
  const warnings: unknown[][] = []
  const gateway = installGateway(engine, { checkIntervalMs: 0, excludeHosts, ...(outbound ? { outbound } : {}), logger: { warn: (...a: unknown[]) => warnings.push(a) } })
  try {
    await run(gateway)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
  }
  return warnings
}

const chat = (content: string) => JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content }] })

/** An engine that puts a reply's placeholders back: the log restore switch on (docs/adr/0003). */
function restoring(): RedactionEngine {
  return new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, restoreLog: true }))
}

test("Node's built-in fetch goes through the gateway: body masked, headers untouched, JSON reply restored", async () => {
  const o = await origin((s, res) => {
    const echoed = (JSON.parse(s.body) as { messages: Array<{ content: string }> }).messages[0]?.content ?? ''
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: `you said: ${echoed}` } }] })
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  try {
    await withGateway(async () => {
      const res = await fetch(`${o.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer upstream-token', 'x-opencode-session': 's1' },
        body: chat(`my key is ${OPENAI}`),
      })
      const reply = (await res.json()) as { choices: Array<{ message: { content: string } }> }
      assert.equal(reply.choices[0]?.message.content, `you said: my key is ${OPENAI}`)
    }, restoring())
    const s = o.seen[0]
    assert.ok(s)
    assert.ok(!s.body.includes(OPENAI))
    assert.match(s.body, PLACEHOLDER)
    assert.equal(s.headers.authorization, 'Bearer upstream-token')
    assert.equal(s.headers['x-opencode-session'], 's1')
    assert.equal(Number(s.headers['content-length']), Buffer.byteLength(s.body))
  } finally {
    await o.close()
  }
})

test('a reply keeps its placeholders by default, and the log restore switch puts them back from the next call (docs/adr/0003)', async () => {
  let placeholder = ''
  const o = await origin((s, res) => {
    placeholder = PLACEHOLDER.exec(s.body)?.[0] ?? ''
    const body = JSON.stringify({ choices: [{ message: { content: `key ${placeholder}` } }] })
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  try {
    await withGateway(async () => {
      // the caller's own coding is kept while nothing is restored, and replaced only when it is
      const call = async (): Promise<string> => {
        const res = await fetch(`${o.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
          body: chat(`key ${OPENAI}`),
        })
        return ((await res.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content ?? ''
      }
      // off by default: the placeholder reaches the caller, and the caller's coding goes as it was
      assert.equal(await call(), `key ${placeholder}`)
      assert.ok(placeholder)
      assert.equal(o.seen[0]?.headers['accept-encoding'], 'br')
      // on, from the next call: the value is put back and the reply is asked for unencoded
      engine.reconfigure(resolveConfig({ ...defaults, restoreLog: true }))
      assert.equal(await call(), `key ${OPENAI}`)
      assert.equal(o.seen[1]?.headers['accept-encoding'], 'identity')
      // and off again: the next reply keeps its placeholders, and the caller's coding is kept again
      engine.reconfigure(defaults)
      assert.equal(await call(), `key ${placeholder}`)
      assert.equal(o.seen[2]?.headers['accept-encoding'], 'br')
    }, engine)
  } finally {
    await o.close()
  }
})

test('nothing of a reply is read, decoded or put back while restore is off (docs/adr/0003)', async () => {
  // an engine whose restorer would throw: if the dispatcher touched the reply while restore is off, the call would fail
  const untouched: RedactionEngine = {
    maskRequest(body) {
      return {
        text: body.replace(OPENAI, '⟦DSH_REDACTED:API_KEY_abcdefgh⟧'),
        restoring: () => false,
        restoreBody: () => {
          throw new Error('restoreBody ran while restore is off')
        },
        streamRestorer: () => ({
          push: () => {
            throw new Error('the stream restorer ran while restore is off')
          },
          end: () => {
            throw new Error('the stream restorer ran while restore is off')
          },
        }),
        finish() {},
      } as Exchange
    },
  }
  const json = await origin((_s, res) => {
    const body = '{"choices":[{"message":{"content":"⟦DSH_REDACTED:API_KEY_abcdefgh⟧"}}]}'
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  const sse = await origin((_s, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"content":"⟦DSH_REDACTED:API_KEY_abcdefgh⟧"}}]}\n\ndata: [DONE]\n\n')
  })
  try {
    const warnings = await withGateway(async () => {
      for (const o of [json, sse]) {
        const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(`key ${OPENAI}`) })
        assert.equal(res.status, 200)
        const text = await res.text()
        assert.ok(text.includes('⟦DSH_REDACTED:API_KEY_abcdefgh⟧'), text)
      }
    }, untouched)
    assert.deepEqual(warnings, [])
  } finally {
    await json.close()
    await sse.close()
  }
})

test('a compressed reply goes through byte for byte while restore is off (docs/adr/0025)', async () => {
  let compressed = Buffer.alloc(0)
  const o = await origin((s, res) => {
    const placeholder = PLACEHOLDER.exec(s.body)?.[0] ?? ''
    compressed = gzipSync(JSON.stringify({ content: placeholder }))
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': compressed.length, 'x-keep': 'yes' })
    res.end(compressed)
  })
  try {
    await withGateway(async () => {
      // undici's request does not decode for the caller: what it gets is what the origin sent
      const res = await request(`${o.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
        body: chat(`key ${OPENAI}`),
      })
      const body = Buffer.from(await res.body.arrayBuffer())
      assert.equal(res.headers['content-encoding'], 'gzip')
      assert.equal(res.headers['x-keep'], 'yes')
      assert.deepEqual(body, compressed, 'the reply was not decoded or rewritten')
    })
  } finally {
    await o.close()
  }
})

test('a reply is handled under the log restore switch its request went out with (docs/adr/0003, 0021)', () => {
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  const call = () => engine.maskRequest(chat(`key ${OPENAI}`), { host: 'api.example.com', path: '/v1/chat/completions' })
  const off = call()
  assert.ok(off)
  assert.equal(off.restoring(), false)
  // turned on while the call is in flight: this reply still goes by the setting it went out with
  engine.reconfigure(resolveConfig({ ...defaults, restoreLog: true }))
  assert.equal(off.restoring(), false)
  const on = call()
  assert.ok(on)
  assert.equal(on.restoring(), true)
  // and off again while it is in flight
  engine.reconfigure(defaults)
  assert.equal(on.restoring(), true)
  off.finish()
  on.finish()
})

test('an event-stream reply is restored line by line while it streams', async () => {
  let release!: () => void
  const firstSeen = new Promise<void>((resolve) => (release = resolve))
  let placeholder = ''
  const o = await origin(async (s, res) => {
    placeholder = PLACEHOLDER.exec(s.body)?.[0] ?? ''
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'thinking' } }] })}\n\n`)
    await firstSeen
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: `key ${placeholder}` } }] })}\n\n`
    const cut = event.indexOf(placeholder) + 6 // split inside the placeholder
    res.write(`: keep-alive\n\n${event.slice(0, cut)}`)
    setTimeout(() => res.end(`${event.slice(cut)}data: [DONE]\n\n`), 20)
  })
  try {
    await withGateway(async () => {
      const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(`key ${OPENAI}`) })
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      const decoder = new TextDecoder()
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        if (text.includes('thinking')) release()
      }
      assert.ok(placeholder)
      assert.ok(text.includes(`"content":"key ${OPENAI}"`), text)
      assert.ok(text.includes(': keep-alive\n'))
      assert.ok(text.endsWith('data: [DONE]\n\n'))
      assert.ok(!text.includes(placeholder))
    }, restoring())
  } finally {
    release()
    await o.close()
  }
})

test('requests that are not model requests pass byte for byte', async () => {
  const o = await origin((_s, res) => res.end('ok'))
  try {
    await withGateway(async () => {
      await (await fetch(`${o.url}/search?q=${OPENAI}`)).text()
      await (await fetch(`${o.url}/v1/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: 'x', key: OPENAI }) })).text()
      await (await fetch(`${o.url}/v1/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: `key ${OPENAI}` }) })).text()
      await (await fetch(`${o.url}/upload`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: chat(OPENAI) })).text()
    })
    assert.equal(o.seen[0]?.url, `/search?q=${OPENAI}`)
    assert.ok(!o.seen[1]?.body.includes(OPENAI), 'a string `input` is a model request')
    assert.match(o.seen[1]?.body ?? '', /⟦DSH_REDACTED:API_KEY_[a-z2-7]{8}⟧/)
    assert.ok(!o.seen[2]?.body.includes(OPENAI), 'a `prompt` is a model request')
    assert.match(o.seen[2]?.body ?? '', /⟦DSH_REDACTED:API_KEY_[a-z2-7]{8}⟧/)
    assert.equal(o.seen[3]?.body, chat(OPENAI), 'a non-JSON content type is not read')
  } finally {
    await o.close()
  }
})

test('one message sent on its own is masked like the request that holds it (docs/adr/0001)', async () => {
  const o = await origin((s, res) => {
    const echoed = (JSON.parse(s.body) as { content: string }).content
    const body = JSON.stringify({ ok: true, echo: `stored: ${echoed}` })
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  const single = JSON.stringify({ role: 'user', content: `my key is ${OPENAI}` })
  try {
    await withGateway(async () => {
      const res = await fetch(`${o.url}/api/v1/sessions/s1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: single,
      })
      const reply = (await res.json()) as { echo: string }
      assert.equal(reply.echo, `stored: my key is ${OPENAI}`, 'the reply is restored like a model reply')
    }, restoring())
    const s = o.seen[0]
    assert.ok(s)
    assert.ok(!s.body.includes(OPENAI))
    assert.match(s.body, PLACEHOLDER)
    assert.equal(Number(s.headers['content-length']), Buffer.byteLength(s.body))
  } finally {
    await o.close()
  }
})

test('every request through the gateway is counted, whatever becomes of it (docs/adr/0043)', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const tracker = new OutboundTracker()
  try {
    await withGateway(async () => {
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
      await (await fetch(`${o.url}/upload`, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })).text()
    }, undefined, [], tracker)
    const snap = tracker.snapshot()
    assert.equal(snap.requests, 2)
    const row = snap.hosts[0]
    assert.ok(row)
    assert.equal(snap.hosts.length, 1)
    assert.equal(row.host, new URL(o.url).host)
    assert.equal(row.n, 2)
    assert.equal(row.verdicts.masked, 1, 'the model request went through masking')
    assert.equal(row.verdicts.passed, 1, 'a body that is not a model request was counted too')
    assert.deepEqual(row.methods, { POST: 1, PUT: 1 })
    assert.ok(row.paths.some((p) => p.path === '/v1/chat/completions'))
  } finally {
    await o.close()
  }
})

test('a record says which half masked it, and a session-less one keeps no session', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const engine = new PrivacyEngine(randomBytes(32), defaults)
  try {
    await withGateway(async () => {
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
    }, engine)
    const [record] = engine.records.recent()
    assert.ok(record)
    assert.equal(record.layer, 'dispatcher', 'the record says which half masked it (docs/adr/0040)')
    assert.equal(record.session, undefined)
    // the caller-inference that was tried and withdrawn must not come back as a
    // field: the stack it read never reached the caller (docs/adr/0043)
    assert.equal('origin' in record, false)
    assert.equal('originChain' in record, false)
    // a request a session started is named by the session
    await withGateway(async () => {
      await (await fetch(`${o.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': 's1' },
        body: chat(OPENAI),
      })).text()
    }, engine)
    assert.equal(engine.records.recent(1, 's1')[0]?.session, 's1')
  } finally {
    await o.close()
  }
})

/** Runs `body` inside the context a model call gives, which is where a request learns it is one (docs/adr/0020, 0032). */
async function asModelRequest(body: () => Promise<void>): Promise<void> {
  const stream = asModelCall(
    () =>
      (async function* () {
        await body()
        yield 0
      })(),
  )
  for await (const _ of stream) break
}

/** Installs a gateway with `options`, runs `run`, and puts the global dispatcher back as it was. */
async function withInstalled(run: () => Promise<void>, options: Parameters<typeof installGateway>[1]) {
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, ...options })
  try {
    await run()
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
  }
}

test('a model request this half hands to llm/stream is not counted as sent unmasked (docs/adr/0040, 0043)', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  try {
    // stream mode: the dispatcher lets every model request by, and the other
    // half is the one masking it
    const delegated = new OutboundTracker()
    await withInstalled(
      async () => {
        await asModelRequest(async () => {
          await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
        })
      },
      { skip: () => true, delegated: () => true, outbound: delegated },
    )
    assert.deepEqual(delegated.snapshot().hosts[0]?.verdicts, { masked: 0, egress: 0, stream: 1, passed: 0, refused: 0 }, 'handed to the stream half, not let out unmasked')
    // a plugin's own JSON POST in the same mode never passes llm/stream: calling
    // that "handed to the stream layer" would be the same false answer the
    // other way round
    const plugin = new OutboundTracker()
    await withInstalled(
      async () => {
        await (await fetch(`${o.url}/api/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"event":"x"}' })).text()
      },
      { skip: () => true, delegated: () => true, outbound: plugin },
    )
    assert.equal(plugin.snapshot().hosts[0]?.verdicts.passed, 1, 'a request outside any model call went as it came')
    assert.equal(plugin.snapshot().hosts[0]?.verdicts.stream, 0)
    // masking off, an excluded provider, or a session with its own switch off:
    // the bypass is not the layer's, so the body really did go as it came
    const passed = new OutboundTracker()
    await withInstalled(
      async () => {
        await asModelRequest(async () => {
          await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
        })
      },
      { skip: () => true, delegated: () => false, outbound: passed },
    )
    assert.equal(passed.snapshot().hosts[0]?.verdicts.passed, 1)
    assert.equal(passed.snapshot().hosts[0]?.verdicts.stream, 0)
    // a host in excludeHosts is still masked by the other half in this mode —
    // the list does not read `excludeHosts`, which only applies to this layer
    const excludedHost = new OutboundTracker()
    await withInstalled(
      async () => {
        await asModelRequest(async () => {
          await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
        })
      },
      { skip: () => true, delegated: () => true, excludeHosts: [new URL(o.url).host], outbound: excludedHost },
    )
    assert.equal(excludedHost.snapshot().hosts[0]?.verdicts.stream, 1, 'the request left masked, at a layer this one cannot see')
    // a predicate that throws may not fail the request, and may not answer "yes"
    const broken = new OutboundTracker()
    const warnings: unknown[][] = []
    const before = getGlobalDispatcher()
    const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
      checkIntervalMs: 0,
      skip: () => true,
      delegated: () => {
        throw new Error('delegated is broken')
      },
      outbound: broken,
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    })
    try {
      await asModelRequest(async () => {
        await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
      })
    } finally {
      gateway.dispose()
      setGlobalDispatcher(before)
    }
    assert.equal(broken.snapshot().hosts[0]?.verdicts.passed, 1, 'an observer that cannot answer leaves the request as it was')
    const said = warnings.filter((w) => String(w[0]).includes('could not tell whether the other half'))
    assert.equal(said.length, 1, 'said once, in its own words, instead of going quiet')
  } finally {
    await o.close()
  }
})

test('an egress request is counted by what the egress path did with it, not by entering it (docs/adr/0043)', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  try {
    const host = new URL(o.url).host
    let nonJson: 'block' | 'pass' = 'block'
    let maxBytes = 4096
    const tracker = new OutboundTracker()
    await withInstalled(
      async () => {
        // masked one-way and sent
        await (await fetch(`${o.url}/api/v1/sessions/dsh-1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'user', parts: [{ type: 'text', text: OPENAI }] }) })).text()
        // refused by the byte limit: it never left, so it is not "egress masked"
        maxBytes = 8
        await fetch(`${o.url}/api/v1/sessions/dsh-2/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'user', parts: [{ type: 'text', text: 'x'.repeat(200) }] }) }).then(
          () => assert.fail('an oversize egress body was sent'),
          () => undefined,
        )
        // a body that is not JSON, let through by `egressNonJson: pass`
        maxBytes = 4096
        nonJson = 'pass'
        await (await fetch(`${o.url}/api/v1/sessions/dsh-3/messages`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'role=user' })).text()
      },
      { egress: { snapshot: () => ({ active: true, hosts: [host], maxBytes, nonJson }) }, outbound: tracker },
    )
    const row = tracker.snapshot().hosts[0]
    assert.ok(row)
    assert.equal(row.verdicts.egress, 1, 'the body this path masked is the one it sent')
    assert.equal(row.verdicts.refused, 1, 'a body past the limit never left, and the list says so')
    assert.equal(row.verdicts.passed, 1, 'a non-JSON body let through went as it came')
  } finally {
    await o.close()
  }
})

test('a request the layer under the gateway cannot send is counted as not sent', async () => {
  const tracker = new OutboundTracker()
  const failing = {
    dispatch() {
      throw new Error('the layer under the gateway threw')
    },
  } as unknown as Dispatcher
  const gateway = new MaskingDispatcher(failing, new PrivacyEngine(randomBytes(32), defaults), { outbound: tracker })
  let failed: Error | undefined
  // the legacy handler shape: every callback is there, and the error is the
  // one this test reads
  const handler = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'onResponseError'
          ? (_controller: unknown, err: Error) => {
              failed = err
            }
          : () => {},
    },
  )
  const body = Buffer.from(chat(OPENAI))
  const sent = gateway.dispatch(
    { origin: 'http://127.0.0.1:1', path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(body.length) }, body },
    handler as never,
  )
  assert.equal(sent, true)
  // the interception reads the body first, so the verdict lands a turn later
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(failed instanceof Error, 'the caller is told the request did not go')
  const row = tracker.snapshot().hosts[0]
  assert.ok(row)
  assert.equal(row.verdicts.refused, 1, 'a body that never reached the socket did not go out masked')
  assert.equal(row.verdicts.masked, 0)
})

test('a request the gateway hands on is counted as not sent when the layer under it throws, and the caller still sees the error', async () => {
  const tracker = new OutboundTracker()
  const failing = {
    dispatch() {
      throw new Error('the layer under the gateway threw')
    },
  } as unknown as Dispatcher
  const gateway = new MaskingDispatcher(failing, new PrivacyEngine(randomBytes(32), defaults), { outbound: tracker })
  // a body no layer would mask: this is the path the gateway hands straight on
  assert.throws(
    () => gateway.dispatch({ origin: 'http://127.0.0.1:1', path: '/health', method: 'GET', headers: {} }, {} as never),
    /the layer under the gateway threw/,
    'the error belongs to the caller, the list only records that nothing went',
  )
  assert.deepEqual(tracker.snapshot().hosts[0]?.verdicts, { masked: 0, egress: 0, stream: 0, passed: 0, refused: 1 })
  assert.equal(tracker.snapshot().requests, 1, 'a request that failed on the way out is still a request that came through')
})

test('the structured half runs in a model call, so what its adapter sends is counted as handed to it (docs/adr/0020, 0032, 0043)', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const tracker = new OutboundTracker()
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, intercept: 'stream' }))
  let inside: { inCall: boolean; session: string | undefined } | undefined
  const llm = {
    stream: () => {
      // what an adapter does while the call runs, which is where a request is
      // made and where the gateway has to see a model call
      inside = { inCall: inModelCall(), session: currentSession() }
      return (async function* () {
        await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
        yield { type: 'text-delta', text: 'ok' } as WireChunk
      })()
    },
  }
  const listener = makeStreamListener({
    engine,
    llm: () => llm as never,
    excluded: () => [],
    sessionOff: () => false,
    enabled: () => true,
    logger: { info: () => {}, warn: () => {} },
  })
  const call = { provider: 'openai', model: 'm', sessionId: 's-e2e', messages: [{ role: 'user', content: OPENAI }] } as unknown as WireRequest
  const unmasked = () =>
    (async function* () {
      yield { type: 'text-delta', text: 'unmasked' } as WireChunk
    })()
  try {
    // the wiring index.ts uses for the structured half
    await withInstalled(
      async () => {
        const source = routeStream(call.provider, [], () => listener(call, unmasked), call.sessionId)
        for await (const _ of source) break
      },
      { skip: () => true, delegated: () => true, outbound: tracker },
    )
    assert.ok(inside, 'the adapter ran')
    assert.equal(inside.inCall, true, 'a request an adapter makes is a model call, or the upgrade rule cannot tell one apart (docs/adr/0032)')
    assert.equal(inside.session, 's-e2e', 'and the session is named, so its own tab has something to show')
    assert.deepEqual(tracker.snapshot().hosts[0]?.verdicts, { masked: 0, egress: 0, stream: 1, passed: 0, refused: 0 }, 'masked by the other half, not let out unmasked')
    assert.equal(tracker.snapshot('s-e2e').requests, 1, 'the session bucket is filled in this mode too')
  } finally {
    await o.close()
  }
})

test('excludeHosts are never rewritten', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  try {
    const host = new URL(o.url).host
    await withGateway(async () => {
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
    }, undefined, [host])
    assert.equal(o.seen[0]?.body, chat(OPENAI))
  } finally {
    await o.close()
  }
})

test('masking that throws fails the request and the origin never sees it (fail-closed)', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const broken: RedactionEngine = {
    maskRequest() {
      throw new Error('boom')
    },
  }
  try {
    const warnings = await withGateway(async () => {
      const err = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) }).then(
        () => assert.fail('request was sent'),
        (e: unknown) => e as Error & { cause?: { code?: string; message?: string } },
      )
      assert.equal(err.cause?.code, 'DSH_PRIVACY_GATEWAY_FAIL_CLOSED')
      assert.match(err.cause?.message ?? '', /request not sent/)
    }, broken)
    assert.equal(o.seen.length, 0)
    assert.equal(warnings.length, 1)
  } finally {
    await o.close()
  }
})

test('a masked request asks for an unencoded reply; one compressed all the same is decoded and restored', async () => {
  let placeholder = ''
  const o = await origin((s, res) => {
    placeholder = PLACEHOLDER.exec(s.body)?.[0] ?? ''
    // an origin that compresses whatever it was asked for
    const body = gzipSync(JSON.stringify({ content: placeholder }))
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': body.length })
    res.end(body)
  })
  try {
    const warnings = await withGateway(async () => {
      const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
      assert.deepEqual(await res.json(), { content: OPENAI })
      assert.equal(res.headers.get('content-encoding'), null)
    }, restoring())
    assert.ok(placeholder)
    assert.equal(o.seen[0]?.headers['accept-encoding'], 'identity')
    assert.deepEqual(warnings, [])
  } finally {
    await o.close()
  }
})

test('a compressed event-stream reply is decoded and restored as it streams', async () => {
  let placeholder = ''
  const o = await origin((s, res) => {
    placeholder = PLACEHOLDER.exec(s.body)?.[0] ?? ''
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'br' })
    const enc = zlib.createBrotliCompress()
    enc.pipe(res)
    enc.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `key ${placeholder}` } }] })}\n\n`)
    enc.flush(zlib.constants.BROTLI_OPERATION_FLUSH, () => enc.end('data: [DONE]\n\n'))
  })
  try {
    await withGateway(async () => {
      const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(`key ${OPENAI}`) })
      const text = await res.text()
      assert.ok(text.includes(`"content":"key ${OPENAI}"`), text)
      assert.ok(!text.includes(placeholder))
      assert.ok(text.endsWith('data: [DONE]\n\n'))
    }, restoring())
  } finally {
    await o.close()
  }
})

test('a reply that names gzip but is not gzip fails downstream, not silently through', async () => {
  const o = await origin((_s, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
    res.end('this is not gzip')
  })
  try {
    await withGateway(async () => {
      const res = await request(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
      await assert.rejects(res.body.text())
    }, restoring())
  } finally {
    await o.close()
  }
})

test('a reply in a coding there is no decoder for goes on as it is, with a warning', async () => {
  const o = await origin((_s, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'x-unknown' })
    res.end('{"content":"⟦DSH_REDACTED:API_KEY_abcdefgh⟧"}')
  })
  try {
    const warnings = await withGateway(async () => {
      const res = await request(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
      assert.equal(await res.body.text(), '{"content":"⟦DSH_REDACTED:API_KEY_abcdefgh⟧"}')
    }, restoring())
    assert.equal(warnings.length, 1)
    assert.match(String(warnings[0]?.[0]), /x-unknown-encoded/)
  } finally {
    await o.close()
  }
})

test('an x-ndjson reply is restored line by line as it streams', async () => {
  let release!: () => void
  const firstSeen = new Promise<void>((resolve) => (release = resolve))
  let placeholder = ''
  let early = false
  const o = await origin(async (s, res) => {
    placeholder = PLACEHOLDER.exec(s.body)?.[0] ?? ''
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(`${JSON.stringify({ message: { content: 'thinking' } })}\n`)
    // a reply held whole would never let the client see the first line: give up waiting after a while
    early = await Promise.race([firstSeen.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 1_000))])
    const line = `${JSON.stringify({ message: { content: `key ${placeholder}` } })}\n`
    const cut = line.indexOf(placeholder) + 6
    res.write(line.slice(0, cut))
    setTimeout(() => res.end(`${line.slice(cut)}${JSON.stringify({ done: true })}\n`), 20)
  })
  try {
    await withGateway(async () => {
      const res = await fetch(`${o.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(`key ${OPENAI}`) })
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      const decoder = new TextDecoder()
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        // the first line arrives before the reply ends: it is not held to the end
        if (text.includes('thinking')) release()
      }
      const lines = text.trimEnd().split('\n').map((l) => JSON.parse(l) as { message?: { content: string } })
      assert.equal(lines.length, 3)
      assert.equal(lines[1]?.message?.content, `key ${OPENAI}`)
      assert.ok(!text.includes(placeholder))
      assert.ok(early, 'the first line came before the reply ended')
    }, restoring())
  } finally {
    release()
    await o.close()
  }
})

/** A fetch to `url` with `body` sent in coding `encoding`. */
const sendEncoded = (url: string, body: Buffer, encoding: string, type = 'application/json') =>
  fetch(url, { method: 'POST', headers: { 'content-type': type, 'content-encoding': encoding }, body })

test('a compressed request body is masked and goes as plain text; one with nothing to mask goes as it came', async () => {
  const o = await emptyOrigin()
  try {
    const plain = chat(`key ${OPENAI}`)
    const zstd = (zlib as unknown as { zstdCompressSync(b: string): Buffer }).zstdCompressSync(plain)
    const quiet = gzipSync(chat('nothing secret here'))
    await withGateway(async () => {
      for (const [body, enc] of [[zstd, 'zstd'], [gzipSync(plain), 'gzip'], [zlib.deflateSync(plain), 'deflate'], [zlib.brotliCompressSync(plain), 'br'], [gzipSync(zlib.brotliCompressSync(plain)), 'br, gzip']] as const) {
        await (await sendEncoded(`${o.url}/v1/responses`, body, enc)).text()
      }
      await (await sendEncoded(`${o.url}/v1/responses`, quiet, 'gzip')).text()
    })
    for (const s of o.seen.slice(0, 5)) {
      assert.ok(!s.body.includes(OPENAI))
      assert.match(s.body, PLACEHOLDER)
      assert.equal(s.headers['content-encoding'], undefined)
      assert.equal(Number(s.headers['content-length']), s.raw.length)
    }
    const last = o.seen[5]
    assert.equal(last?.headers['content-encoding'], 'gzip')
    assert.ok(last?.raw.equals(quiet), 'nothing masked: the compressed bytes as they came')
  } finally {
    await o.close()
  }
})

test('a request body in an unknown coding, one not in the coding it names, or JSON that is not UTF-8 is not sent', async () => {
  const o = await emptyOrigin()
  try {
    const warnings = await withGateway(async () => {
      const cases: Array<[Buffer, string | undefined]> = [
        [Buffer.from(chat(OPENAI)), 'compress'],
        [Buffer.from(chat(OPENAI)), 'gzip'],
        [Buffer.concat([Buffer.from(chat(OPENAI)), Buffer.from([0xff, 0xfe])]), undefined],
      ]
      for (const [body, enc] of cases) {
        const err = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(enc ? { 'content-encoding': enc } : {}) }, body }).then(
          () => assert.fail('request was sent'),
          (e: unknown) => e as Error & { cause?: Error & { code?: string } },
        )
        assert.equal(err.cause?.code, 'DSH_PRIVACY_GATEWAY_FAIL_CLOSED')
        assert.ok(!String(err.cause?.message).includes(OPENAI))
      }
    })
    assert.equal(o.seen.length, 0)
    assert.equal(warnings.length, 3)
    assert.ok(!JSON.stringify(warnings.map((w) => w.map(String))).includes(OPENAI))
  } finally {
    await o.close()
  }
})

/** A WebSocket opened with Node's own WebSocket, which goes through the global dispatcher: whether it opened. */
function openSocket(url: string): Promise<'open' | 'error'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url)
    ws.addEventListener('open', () => {
      ws.close()
      resolve('open')
    })
    ws.addEventListener('error', () => resolve('error'))
  })
}

test('a WebSocket is refused only inside a model call; an explicit bypass still wins there', async () => {
  let upgrades = 0
  const server = createServer()
  server.on('upgrade', (req, socket) => {
    upgrades++
    const accept = createHash('sha1').update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('error', () => {})
    setTimeout(() => socket.destroy(), 50)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const url = `ws://127.0.0.1:${port}/v1/responses`
  const before = getGlobalDispatcher()
  const openInCall = async (provider: unknown, excluded: string[], session?: string): Promise<'open' | 'error'> => {
    async function* adapter(): AsyncGenerator<'open' | 'error'> { yield await openSocket(url) }
    let out: 'open' | 'error' | undefined
    for await (const r of routeStream(provider, excluded, adapter, session)) out = r
    return out as 'open' | 'error'
  }
  try {
    // the production shape: masking on, one session with masking off
    const warnings: unknown[][] = []
    let gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
      checkIntervalMs: 0,
      skip: makeSkip({ owner: () => 'dispatcher', sessionOff: (s) => s === 'sess-off' }),
      logger: { warn: (...a: unknown[]) => warnings.push(a) },
    })
    // a WebSocket a plugin opens outside any model call (dsh-im-infoflow's inbound): let through, warned about once
    assert.equal(await openSocket(url), 'open')
    assert.equal(upgrades, 1)
    assert.equal(warnings.length, 1, 'one warn that the connection is not masked')
    assert.match(String(warnings[0]?.[0]), /was let through: its messages are not masked/)
    assert.match(String(warnings[0]?.[0]), new RegExp(`127\\.0\\.0\\.1:${port}`), 'the warn names the host')
    // a second connection to the same host is not reported again
    assert.equal(await openSocket(url), 'open')
    assert.equal(warnings.length, 1, 'one warn per host, however often it reconnects')
    // inside a model call, even one the host named no session for: the transport is refused before any byte goes out
    assert.equal(await openInCall('openai', []), 'error')
    assert.equal(upgrades, 2)
    assert.equal(warnings.length, 2)
    assert.match(String(warnings[1]?.[0]), /was refused: its messages cannot be masked/)
    // a call the host named a session for is refused the same way
    assert.equal(await openInCall('openai', [], 'sess-1'), 'error')
    assert.equal(upgrades, 2)
    // an excluded provider's stream is let by: its WebSocket opens
    assert.equal(await openInCall('openai', ['openai']), 'open')
    assert.equal(upgrades, 3)
    // an explicit bypass wins inside a call too: this order is the rule (docs/adr/0032)
    assert.equal(await openInCall('openai', [], 'sess-off'), 'open')
    assert.equal(upgrades, 4)
    assert.ok(!JSON.stringify(warnings).includes('sk-'), 'no value in a warn')
    gateway.dispose()
    setGlobalDispatcher(before)
    // masking off altogether opens it, in a call or not: the real skip, composed the host's way
    gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
      checkIntervalMs: 0,
      skip: makeSkip({ owner: () => 'off', sessionOff: () => false }),
    })
    assert.equal(await openInCall('openai', []), 'open')
    assert.equal(upgrades, 5)
    gateway.dispose()
    setGlobalDispatcher(before)
    // so does excludeHosts
    gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, excludeHosts: [`127.0.0.1:${port}`] })
    assert.equal(await openSocket(url), 'open')
    assert.equal(upgrades, 6)
    gateway.dispose()
  } finally {
    setGlobalDispatcher(before)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

/**
 * The code a refused tunnel fails with, read off the dispatcher: a WebSocket's
 * error event hides it (undici reports an empty TypeError), so the handler is
 * driven directly, inside the call the tunnel is opened in.
 */
function refuseCode(g: InstalledGateway): Promise<string | undefined> {
  async function* adapter(): AsyncGenerator<string | undefined> {
    yield await new Promise<string | undefined>((resolve) => {
      const handler = {
        onRequestStart() {},
        onResponseError(_controller: unknown, err: Error & { code?: string }) {
          resolve(err.code)
        },
      }
      g.dispatcher.dispatch({ path: '/v1/responses', method: 'GET', origin: 'http://127.0.0.1:1', upgrade: 'websocket' } as never, handler as never)
    })
  }
  return (async () => {
    for await (const code of routeStream('openai', [], adapter)) return code
    return undefined
  })()
}

test('a tunnel a model call opens fails with the code the gateway promises', async () => {
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), {
    checkIntervalMs: 0,
    skip: makeSkip({ owner: () => 'dispatcher', sessionOff: () => false }),
    logger: { warn: () => {} },
  })
  try {
    assert.equal(await refuseCode(gateway), 'DSH_PRIVACY_GATEWAY_UPGRADE_REFUSED')
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
  }
})

/** A dispatcher that only counts what reaches it, for the chaining tests. */
class CountingAgent extends Agent {
  count = 0
  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    this.count++
    return super.dispatch(opts, handler)
  }
}

test('a dispatcher installed over the gateway is chained downstream by check()', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const proxy = new CountingAgent()
  try {
    await withGateway(async (g) => {
      setGlobalDispatcher(proxy) // dsh-http-proxy installing after us
      assert.equal(g.check(), true)
      assert.equal(getGlobalDispatcher(), g.dispatcher)
      assert.equal(g.check(), false)
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
      assert.equal(proxy.count, 1, 'the request went on through the new dispatcher')
    })
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
  } finally {
    await proxy.close()
    await o.close()
  }
})

test('a dispatcher composed from the gateway does not loop', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  try {
    await withGateway(async (g) => {
      let seen = 0
      const composed = g.dispatcher.compose((dispatch) => (opts, handler) => {
        seen++
        return dispatch(opts, handler)
      })
      setGlobalDispatcher(composed)
      g.check()
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
      assert.equal(seen, 1)
    })
    assert.equal(o.seen.length, 1)
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
  } finally {
    await o.close()
  }
})

test('dispose with another dispatcher on top leaves the gateway passing everything through', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0 })
  const top = gateway.dispatcher.compose((dispatch) => dispatch)
  try {
    setGlobalDispatcher(top)
    gateway.dispose()
    assert.ok(gateway.dispatcher instanceof MaskingDispatcher && gateway.dispatcher.bypass)
    await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
    assert.equal(o.seen[0]?.body, chat(OPENAI))
  } finally {
    setGlobalDispatcher(before)
    await o.close()
  }
})

/** A route layer as oc2dsh's pool would be: it sends each request on to the layer the gateway has after it. */
class RouteLayer extends Dispatcher {
  count = 0
  closed = false
  readonly gateway: MaskingDispatcher
  constructor(gateway: MaskingDispatcher) {
    super()
    this.gateway = gateway
  }
  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    this.count++
    const next = this.gateway.below(this)
    if (!next) throw new Error('no layer after the route layer')
    return next.dispatch(opts, handler)
  }
  override close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }
  override destroy(): Promise<void> {
    return this.close()
  }
}

test('layers go by role: route layers before proxy layers, whichever was installed first', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const proxy = new CountingAgent()
  try {
    await withGateway(async (g) => {
      const base = g.dispatcher.downstream()
      const route = new RouteLayer(g.dispatcher)
      g.dispatcher.chainTo(route) // oc2dsh joins: a route layer by default
      setGlobalDispatcher(proxy) // dsh-http-proxy installs after it
      g.check()
      assert.equal(g.dispatcher.downstream(), route, 'the route layer is still the next hop')
      assert.equal(g.dispatcher.below(route), proxy, 'and the proxy is the one after it')
      assert.deepEqual(g.dispatcher.downstreams().map((l) => [l.dispatcher, l.role]), [[route, 'route'], [proxy, 'proxy'], [base, 'proxy']])
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
      assert.equal(route.count, 1)
      assert.equal(proxy.count, 1, 'the user’s proxy policy still applies')
      // a third plugin replacing the slot goes in as a proxy layer: the route layer keeps its place
      const third = new CountingAgent()
      setGlobalDispatcher(third)
      g.check()
      assert.equal(g.dispatcher.downstream(), route)
      assert.equal(g.dispatcher.below(route), third)
      await third.close()
    })
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
  } finally {
    await proxy.close()
    await o.close()
  }
})

test('chaining a layer again puts it first in its role; release takes it out; a closed one is skipped', async () => {
  await withGateway(async (g) => {
    const base = g.dispatcher.downstream()
    const a = new RouteLayer(g.dispatcher)
    const b = new RouteLayer(g.dispatcher)
    g.dispatcher.chainTo(a)
    g.dispatcher.chainTo(b)
    assert.equal(g.dispatcher.downstream(), b)
    g.dispatcher.chainTo(a)
    assert.equal(g.dispatcher.downstream(), a)
    g.dispatcher.chainTo(a, { role: 'proxy' })
    assert.equal(g.dispatcher.downstream(), b)
    assert.equal(g.dispatcher.below(b), a)
    await b.close()
    assert.equal(g.dispatcher.downstream(), a)
    assert.equal(g.dispatcher.release(b), true)
    assert.equal(g.dispatcher.release(b), false)
    assert.equal(g.dispatcher.release(a), true)
    assert.deepEqual(g.dispatcher.downstreams().map((l) => l.dispatcher), [base])
    assert.equal(g.dispatcher.release(base), false, 'the last layer stays')
    assert.equal(g.dispatcher.below(base), undefined)
  })
})

test('a gateway replaced by a dispatcher that sends it nothing is back on top within the check interval', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 20, logger: { warn() {} } })
  const other = new CountingAgent()
  try {
    setGlobalDispatcher(other)
    await until(() => getGlobalDispatcher() === gateway.dispatcher)
    await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
    assert.equal(other.count, 1)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await other.close()
    await o.close()
  }
})

test('a request through a layer put on top of the gateway puts the gateway back on top', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  try {
    await withGateway(async (g) => {
      setGlobalDispatcher(g.dispatcher.compose((dispatch) => dispatch))
      await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
      assert.equal(getGlobalDispatcher(), g.dispatcher)
    })
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
  } finally {
    await o.close()
  }
})

// ---- review regressions -----------------------------------------------------------

/** An origin that answers every request with an empty JSON object. */
const emptyOrigin = () => origin((_s, res) => res.end('{}'))

/** Waits until `cond` holds, failing after `ms`. */
async function until(cond: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for the condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('Dispatcher1Wrapper.wrapHandler is there: the gateway adapts legacy handlers (fetch, upgrades) with it', () => {
  assert.equal(typeof (Dispatcher1Wrapper as unknown as { wrapHandler?: unknown }).wrapHandler, 'function')
})

test('a Map of headers with content-length is read by undici after the body is rewritten', async () => {
  const o = await emptyOrigin()
  try {
    await withGateway(async () => {
      const body = chat(`key ${OPENAI}`)
      const headers = new Map([['content-type', 'application/json'], ['content-length', String(Buffer.byteLength(body))]])
      const res = await request(`${o.url}/v1/chat/completions`, { method: 'POST', headers: headers as never, body })
      await res.body.text()
      assert.equal(res.statusCode, 200)
    })
    assert.ok(!o.seen[0]?.body.includes(OPENAI))
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
    assert.equal(Number(o.seen[0]?.headers['content-length']), Buffer.byteLength(o.seen[0]?.body ?? ''))
  } finally {
    await o.close()
  }
})

/** An engine that records the info of each request and masks nothing. */
function spyEngine(infos: RequestInfo[]): RedactionEngine {
  return {
    maskRequest(_body, info) {
      infos.push(info)
      return null
    },
  }
}

test('an empty session header does not hide the session the stream names', async () => {
  const o = await emptyOrigin()
  const infos: RequestInfo[] = []
  try {
    await withGateway(async () => {
      async function* adapter() {
        const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', session_id: '' }, body: chat('hi') })
        yield await res.text()
      }
      for await (const _ of routeStream('openai', [], adapter, 'sess-ctx')) void _
    }, spyEngine(infos))
    assert.equal(infos[0]?.session, 'sess-ctx')
  } finally {
    await o.close()
  }
})

test('masking that fails, even past maskRequest, is never sent and nothing reported quotes the body', async () => {
  const o = await emptyOrigin()
  const throwing: RedactionEngine = {
    maskRequest() {
      throw new Error(`cannot mask ${OPENAI}`)
    },
  }
  // an exchange that fails when its text is read: the failure comes after maskRequest returned
  const late: RedactionEngine = {
    maskRequest() {
      return {
        get text(): string {
          throw new TypeError(`late ${OPENAI}`)
        },
        restoring: () => false,
        restoreBody: (t) => t,
        streamRestorer: () => ({ push: (c) => String(c), end: () => '' }),
        finish() {},
      } as Exchange
    },
  }
  const rejections: unknown[] = []
  const onRejection = (e: unknown) => rejections.push(e)
  process.on('unhandledRejection', onRejection)
  try {
    for (const engine of [throwing, late]) {
      const warnings = await withGateway(async () => {
        const err = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) }).then(
          () => assert.fail('request was sent'),
          (e: unknown) => e as Error & { cause?: Error & { code?: string; cause?: unknown } },
        )
        assert.equal(err.cause?.code, 'DSH_PRIVACY_GATEWAY_FAIL_CLOSED')
        assert.equal(err.cause?.cause, undefined, 'the engine error is not passed on')
        assert.ok(!String(err.cause?.message).includes(OPENAI))
        assert.ok(!String(err.cause?.stack).includes(OPENAI))
      }, engine)
      assert.equal(warnings.length, 1)
      assert.ok(!JSON.stringify(warnings.map((w) => w.map(String))).includes(OPENAI), 'no log line quotes the value')
    }
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(rejections, [])
    assert.equal(o.seen.length, 0)
  } finally {
    process.off('unhandledRejection', onRejection)
    await o.close()
  }
})

test('a JSON reply that cannot be restored goes on as it came, with one warning that has no value', async () => {
  const o = await origin((_s, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"content":"⟦DSH_REDACTED:API_KEY_abcdefgh⟧"}')
  })
  const failing: RedactionEngine = {
    maskRequest(body) {
      return {
        text: body.replace(OPENAI, '⟦DSH_REDACTED:API_KEY_abcdefgh⟧'),
        restoring: () => true,
        restoreBody: () => {
          throw new Error(`restore ${OPENAI}`)
        },
        streamRestorer: () => ({ push: (c) => String(c), end: () => '' }),
        finish() {},
      } as Exchange
    },
  }
  try {
    const warnings = await withGateway(async () => {
      const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
      assert.equal(await res.text(), '{"content":"⟦DSH_REDACTED:API_KEY_abcdefgh⟧"}')
    }, failing)
    assert.equal(warnings.length, 1)
    assert.match(String(warnings[0]?.[0]), /could not be restored/)
    assert.ok(!JSON.stringify(warnings.map((w) => w.map(String))).includes(OPENAI))
  } finally {
    await o.close()
  }
})

test('a request whose body fails while it is read is not sent (docs/adr/0005)', async () => {
  const o = await emptyOrigin()
  try {
    await withGateway(async () => {
      async function* body() {
        yield Buffer.from(chat(OPENAI).slice(0, 20))
        throw new Error('caller went away')
      }
      await assert.rejects(request(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Readable.from(body()) }), /caller went away/)
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(o.seen.length, 0)
  } finally {
    await o.close()
  }
})

test('a streamed request body is read whole and masked, a value split across its chunks too', async () => {
  const o = await emptyOrigin()
  try {
    await withGateway(async () => {
      const text = chat(`key ${OPENAI}`)
      const cut = text.indexOf(OPENAI) + 10
      async function* body() {
        yield Buffer.from(text.slice(0, cut))
        await new Promise((r) => setTimeout(r, 1))
        yield text.slice(cut)
      }
      const res = await request(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Readable.from(body()) })
      await res.body.text()
    })
    assert.ok(!o.seen[0]?.body.includes(OPENAI))
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
  } finally {
    await o.close()
  }
})

test('dispose hands the global slot to a proxy layer, never to a route layer, and the gateway passes through from then on', async () => {
  const o = await emptyOrigin()
  const before = getGlobalDispatcher()
  const proxy = new CountingAgent()
  try {
    // a route layer chained, nothing on top: the dispatcher it was installed on is global again
    let g = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0 })
    g.dispatcher.chainTo(new RouteLayer(g.dispatcher))
    g.dispose()
    assert.equal(getGlobalDispatcher(), before)
    // a proxy found on top and adopted: it stays global
    g = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, logger: { warn() {} } })
    g.dispatcher.chainTo(new RouteLayer(g.dispatcher))
    setGlobalDispatcher(proxy)
    g.check()
    const held = g.dispatcher.compose((dispatch) => dispatch) // a layer that holds the gateway
    g.dispose()
    assert.equal(getGlobalDispatcher(), proxy)
    assert.equal(g.dispatcher.bypass, true)
    await new Promise<void>((resolve, reject) => {
      held.dispatch(
        { origin: o.url, path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) },
        { onRequestStart() {}, onResponseStart() {}, onResponseData() {}, onResponseEnd: () => resolve(), onResponseError: (_c, e) => reject(e) },
      )
    })
    assert.equal(o.seen[0]?.body, chat(OPENAI), 'a disposed gateway masks nothing')
  } finally {
    setGlobalDispatcher(before)
    await proxy.close()
    await o.close()
  }
})

test('a new gateway goes on top of what a disposed one handed back, so reloads do not stack gateways', async () => {
  const o = await emptyOrigin()
  const before = getGlobalDispatcher()
  try {
    const g1 = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0 })
    const top = g1.dispatcher.compose((dispatch) => dispatch)
    setGlobalDispatcher(top)
    g1.dispose()
    // the dispatcher on top goes away and puts back the one it was installed on: the disposed gateway
    setGlobalDispatcher(g1.dispatcher)
    const g2 = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, logger: { warn() {} } })
    assert.deepEqual(g2.dispatcher.downstreams().map((l) => l.dispatcher), [before])
    // one found on top later is unwrapped the same way
    setGlobalDispatcher(g1.dispatcher)
    g2.check()
    assert.deepEqual(g2.dispatcher.downstreams().map((l) => l.dispatcher), [before])
    await (await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })).text()
    assert.match(o.seen[0]?.body ?? '', PLACEHOLDER)
    g2.dispose()
    assert.equal(getGlobalDispatcher(), before)
  } finally {
    setGlobalDispatcher(before)
    await o.close()
  }
})

/** Whether a dispatcher reports itself closed/destroyed, the way the gateway reads it. */
function isClosedShape(d: Dispatcher): boolean {
  const shape = d as unknown as { closed?: boolean; destroyed?: boolean }
  return shape.closed === true || shape.destroyed === true
}

test('a fallback closed under a live gateway is never handed back to the global slot', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const before = getGlobalDispatcher()
  const corpse = new CountingAgent()
  setGlobalDispatcher(corpse)
  const warnings: unknown[][] = []
  const g = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, logger: { warn: (...a: unknown[]) => warnings.push(a) } })
  try {
    // The next generation of the plugin that owned the slot joins as a route
    // layer, then that plugin closes the router the gateway was installed on.
    g.dispatcher.chainTo(new RouteLayer(g.dispatcher), { role: 'route' })
    await corpse.close()
    g.dispose()
    const handed = getGlobalDispatcher()
    assert.notEqual(handed, corpse, 'a dead layer is not handed back')
    assert.equal(isClosedShape(handed), false, 'the global slot carries requests again')
    assert.equal(g.dispatcher.handback(), handed, 'repeated handbacks share the one replacement')
    assert.ok(warnings.join('\n').includes('closed under it'), 'the replacement is reported')
    const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
    await res.text()
    assert.equal(o.seen.length, 1, 'the process goes on working without a restart')
  } finally {
    setGlobalDispatcher(before)
    await o.close()
  }
})

test('a gateway installed on a closed global dispatcher replaces it instead of inheriting it', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const before = getGlobalDispatcher()
  const corpse = new CountingAgent()
  setGlobalDispatcher(corpse)
  await corpse.close()
  const g = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, logger: { warn() {} } })
  try {
    assert.equal(g.dispatcher.downstreams().some((l) => l.dispatcher === corpse), false, 'the dead layer is not a downstream')
    const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
    await res.text()
    assert.equal(o.seen.length, 1)
    g.dispose()
    assert.notEqual(getGlobalDispatcher(), corpse)
  } finally {
    setGlobalDispatcher(before)
    g.dispose()
    await o.close()
  }
})

test('check() does not adopt a closed dispatcher that took the slot', async () => {
  const before = getGlobalDispatcher()
  const corpse = new CountingAgent()
  await corpse.close()
  const g = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, logger: { warn() {} } })
  try {
    setGlobalDispatcher(corpse)
    assert.equal(g.check(), true, 'the gateway reinstalls itself')
    assert.equal(g.dispatcher.downstreams().some((l) => l.dispatcher === corpse), false, 'a dead layer is not chained')
    assert.equal(getGlobalDispatcher(), g.dispatcher)
  } finally {
    setGlobalDispatcher(before)
    g.dispose()
  }
})

test('a model body past the size this process holds is refused, before and after its coding (docs/adr/0044)', async () => {
  const o = await origin((s, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, echo: s.body.length }))
  })
  const before = getGlobalDispatcher()
  const gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, maxBodyBytes: 4096 })
  try {
    // the body as it stands is past the cap: it is not read to the end, so the fetch fails
    await assert.rejects(
      fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat('x'.repeat(8192)) }),
      /fetch failed/,
    )
    assert.equal(o.seen.length, 0, 'nothing reached the origin')
    // a small body that decodes past it: the same cap, taken off after the coding
    const bomb = zlib.gzipSync(Buffer.from(chat('y'.repeat(65536)), 'utf8'))
    assert.ok(bomb.length < 4096, 'the compressed body itself is small')
    await assert.rejects(
      fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: bomb }),
      /fetch failed/,
    )
    assert.equal(o.seen.length, 0, 'a body that decodes past the cap is not sent either')
    // a request under it still goes, so the cap is a cap and not a switch
    const ok = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat('short') })
    assert.equal(ok.status, 200)
    assert.equal(o.seen.length, 1)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await o.close()
  }
})

test('a reply past the size this process holds fails the reply rather than growing here (docs/adr/0044)', async () => {
  const big = JSON.stringify({ messages: [{ role: 'assistant', content: 'z'.repeat(8192) }] })
  const o = await origin((_s, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(big) })
    res.end(big)
  })
  const before = getGlobalDispatcher()
  const gateway = installGateway(restoring(), { checkIntervalMs: 0, maxReplyBytes: 4096 })
  try {
    await assert.rejects(async () => {
      const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
      await res.text()
    })
    assert.equal(o.seen.length, 1, 'the reply was read from the origin and stopped at the cap')
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await o.close()
  }
})

test('an outbound list that throws neither holds a request nor keeps quiet about it (docs/adr/0043)', async () => {
  const o = await origin((_s, res) => res.end('{}'))
  const before = getGlobalDispatcher()
  const warnings: unknown[][] = []
  // one list that cannot note a request, one that cannot record its outcome
  const broken = {
    begin: () => { throw new Error('begin is broken') },
    snapshot: () => ({ since: '', requests: 0, hosts: [], recent: [], dropped: { hosts: 0, requests: 0, bytes: 0, capped: false } }),
  } as unknown as OutboundTracker
  let gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, outbound: broken, logger: { warn: (...a: unknown[]) => warnings.push(a) } })
  try {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
      assert.equal(res.status, 200, 'the request went')
      await res.text()
    }
    assert.equal(o.seen.length, 3)
    const said = warnings.filter((w) => String(w[0]).includes('the outbound list failed'))
    assert.equal(said.length, 1, 'said once, not once per request')
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
  }
  // the outcome side: a verdict that throws is swallowed the same way
  const tracker = new OutboundTracker()
  const brokenVerdict = {
    begin: () => ({ verdict: () => { throw new Error('verdict is broken') } }),
    snapshot: () => tracker.snapshot(),
  } as unknown as OutboundTracker
  warnings.length = 0
  gateway = installGateway(new PrivacyEngine(randomBytes(32), defaults), { checkIntervalMs: 0, outbound: brokenVerdict, logger: { warn: (...a: unknown[]) => warnings.push(a) } })
  try {
    const res = await fetch(`${o.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(OPENAI) })
    assert.equal(res.status, 200)
    await res.text()
    assert.equal(warnings.filter((w) => String(w[0]).includes('the outbound list failed')).length, 1)
  } finally {
    gateway.dispose()
    setGlobalDispatcher(before)
    await o.close()
  }
})
