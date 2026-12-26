import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs, { type FileHandle } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

import { QueryEngine, type QueryOptions, type QueryReply, type QueryStore } from '../src/query.ts'

const DAY = '2026-12-01'
const START = { mode: 'start', from: DAY, to: '2026-12-02', event: 'all' } as const

function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { wait, release }
}

function rows(count: number, title = 'fixture'): string {
  return Array.from({ length: count }, (_, key) => JSON.stringify({
    key: key + 1, time: `${DAY}T12:00:00Z`, tookMs: 1, what: 'chat',
    host: 'api.example.com', title, n: 1, values: [], restored: 0, unmapped: 0,
  })).join('\n') + '\n'
}

interface Tracked {
  handle: FileHandle
  close: () => Promise<void>
  closes: number
  reads: number
}

/** Real file handles make ownership assertions independent of garbage collection. */
async function fixture(t: TestContext, body: (f: {
  path: string
  store: QueryStore
  handles: Tracked[]
  engine: (options?: Partial<QueryOptions>) => QueryEngine
  hooks: { opened?: () => Promise<void>; reading?: () => Promise<void>; closing?: () => Promise<void>; readBytes?: number }
}) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'pgw-query-lifecycle-'))
  const path = join(dir, `${DAY}.jsonl`)
  await fs.writeFile(path, rows(6), { mode: 0o600 })
  const store: QueryStore = {
    loaded: Promise.resolve(), memoryRecords: () => [], liveRecords: () => [],
    loadedLocations: () => new Set(), droppedCounts: () => new Map(),
    dayFiles: async () => [DAY], dayPath: () => path,
  }
  const handles: Tracked[] = []
  const engines: QueryEngine[] = []
  const hooks: { opened?: () => Promise<void>; reading?: () => Promise<void>; closing?: () => Promise<void>; readBytes?: number } = {}
  const realOpen = fs.open.bind(fs)
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await realOpen(...args)
    if (args[0] !== path) return handle
    const tracked = { handle, close: handle.close.bind(handle), closes: 0, reads: 0 }
    handles.push(tracked)
    const read = handle.read.bind(handle)
    t.mock.method(handle, 'close', async () => {
      tracked.closes++
      await hooks.closing?.()
      await tracked.close()
    })
    t.mock.method(handle, 'read', async (buffer: Buffer, offset: number, length: number, position: number) => {
      tracked.reads++
      await hooks.reading?.()
      return read(buffer, offset, Math.min(length, hooks.readBytes ?? length), position)
    })
    await hooks.opened?.()
    return handle
  })
  syncBuiltinESMExports()
  try {
    await body({ path, store, handles, hooks, engine: (options = {}) => {
      const q = new QueryEngine({ store, sliceMs: 1000, project: (text) => text, ...options })
      engines.push(q)
      return q
    } })
  } finally {
    // Each test releases its barriers before cleanup; diagnostics never count as engine closes.
    try {
      for (const q of engines) await q.dispose()
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      for (const tracked of handles) if (tracked.handle.fd !== -1) await tracked.close()
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}

function closed(handles: Tracked[]): void {
  assert.ok(handles.length > 0, 'the query must open a real day file')
  for (const h of handles) {
    assert.equal(h.closes, 1, 'each query handle must close exactly once before its slice returns')
    assert.equal(h.handle.fd, -1, 'the operating-system descriptor must already be closed')
  }
}

function ready(reply: QueryReply): Extract<QueryReply, { status: 'ready' | 'partial' }> {
  assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
  return reply as Extract<QueryReply, { status: 'ready' | 'partial' }>
}

for (const [reason, options] of [
  ['too-many-matches', { maxCandidates: 2 }],
  ['key-space', { maxKeys: 2 }],
] as const) {
  test(`a ${reason} hard stop returns its real file descriptor before disposal`, async (t) => {
    await fixture(t, async ({ engine, handles }) => {
      const q = engine(options)
      const reply = await q.run(START)
      assert.equal(reply.status, 'paused')
      if (reply.status !== 'paused') return
      assert.equal(reply.reason, reason)
      assert.equal(reply.canResume, false)
      closed(handles)
      const page = ready(await q.run({ mode: 'partial', queryId: reply.queryId }))
      assert.equal(page.page.matchedRequests, 2)
      await q.dispose()
      closed(handles)
    })
  })
}

test('a paused slice owns no descriptor, and resumed slices retain every row exactly once', async (t) => {
  await fixture(t, async ({ engine, handles }) => {
    const q = engine({ sliceMs: 0 })
    let reply = await q.run(START)
    assert.equal(reply.status, 'paused')
    closed(handles)
    for (let n = 0; reply.status === 'paused' && n < 20; n++) {
      reply = await q.run({ mode: 'resume', queryId: reply.queryId })
      closed(handles)
    }
    const page = ready(reply).page
    assert.equal(page.matchedRequests, 6)
    assert.equal(new Set(page.items.map((r) => r.key)).size, 6)
    assert.ok(handles.length > 1, 'resume must open its own slice-local handle')
  })
})

test('normal EOF closes the descriptor once before publishing, including repeated disposal', async (t) => {
  await fixture(t, async ({ engine, handles }) => {
    const q = engine()
    assert.equal(ready(await q.run(START)).page.matchedRequests, 6)
    closed(handles)
    await q.dispose()
    await q.dispose()
    closed(handles)
  })
})

test('disposal waits for a late open and closes it without reading or publishing', async (t) => {
  await fixture(t, async ({ engine, handles, hooks }) => {
    const entered = gate()
    const release = gate()
    hooks.opened = async () => { entered.release(); await release.wait }
    const q = engine()
    const pending = q.run(START)
    let disposing: Promise<void> | undefined
    try {
      await entered.wait
      let settled = false
      disposing = Promise.resolve(q.dispose()).then(() => { settled = true })
      await setImmediate()
      assert.equal(settled, false, 'dispose must await the outstanding open')
      release.release()
      await disposing
      const reply = await pending
      assert.ok(reply.status === 'error' && reply.code === 'CURSOR_EXPIRED', JSON.stringify(reply))
      assert.equal(handles.reduce((n, h) => n + h.reads, 0), 0)
      closed(handles)
      const count = handles.length
      assert.equal((await q.run(START)).status, 'error')
      assert.ok('code' in await q.detail('unheld'))
      assert.equal(handles.length, count, 'a disposed engine must not reopen files')
    } finally {
      release.release()
      await pending
      await disposing
    }
  })
})

for (const stage of ['loaded', 'dayFiles'] as const) {
  test(`disposal waits for start in ${stage} and prevents later disk admission`, async (t) => {
    await fixture(t, async ({ engine, store, handles }) => {
      const entered = gate()
      const release = gate()
      let listings = 0
      if (stage === 'loaded') store.loaded = release.wait
      store.dayFiles = async () => {
        listings++
        entered.release()
        if (stage === 'dayFiles') await release.wait
        return [DAY]
      }
      const q = engine()
      const pending = q.run(START)
      let disposing: Promise<void> | undefined
      try {
        if (stage === 'dayFiles') await entered.wait
        let settled = false
        disposing = Promise.resolve(q.dispose()).then(() => { settled = true })
        await setImmediate()
        assert.equal(settled, false, 'dispose must include starts not yet registered as builds')
        release.release()
        await disposing
        const reply = await pending
        assert.ok(reply.status === 'error' && reply.code === 'CURSOR_EXPIRED', JSON.stringify(reply))
        assert.equal(handles.length, 0, 'a revoked start must not open its day files')
        assert.equal(listings, stage === 'loaded' ? 0 : 1)
      } finally {
        release.release()
        await pending
        await disposing
      }
    })
  })
}

test('disposal waits for an outstanding read and does not publish its late result', async (t) => {
  await fixture(t, async ({ engine, handles, hooks }) => {
    const entered = gate()
    const release = gate()
    hooks.reading = async () => { entered.release(); await release.wait }
    const q = engine()
    const pending = q.run(START)
    let disposing: Promise<void> | undefined
    try {
      await entered.wait
      let settled = false
      disposing = Promise.resolve(q.dispose()).then(() => { settled = true })
      await setImmediate()
      assert.equal(settled, false)
      release.release()
      await disposing
      const reply = await pending
      assert.ok(reply.status === 'error' && reply.code === 'CURSOR_EXPIRED', JSON.stringify(reply))
      assert.equal(handles.reduce((n, h) => n + h.reads, 0), 1, 'revocation must prevent any next read')
      closed(handles)
    } finally {
      release.release()
      await pending
      await disposing
    }
  })
})

test('reset waits for an in-flight read, revokes its result, and leaves the engine usable', async (t) => {
  await fixture(t, async ({ engine, handles, hooks }) => {
    const entered = gate()
    const release = gate()
    hooks.reading = async () => { entered.release(); await release.wait }
    const q = engine()
    const pending = q.run(START)
    let resetting: Promise<void> | undefined
    try {
      await entered.wait
      let settled = false
      resetting = q.reset().then(() => { settled = true })
      await setImmediate()
      assert.equal(settled, false, 'reset waits for the in-flight slice and file cleanup')
      release.release()
      await resetting
      const reply = await pending
      assert.ok(reply.status === 'error' && reply.code === 'CURSOR_EXPIRED', JSON.stringify(reply))
      closed(handles)
      hooks.reading = undefined
      const fresh = ready(await q.run(START))
      assert.equal(fresh.page.matchedRequests, 6)
      await q.dispose()
    } finally {
      release.release()
      await pending
      await resetting
    }
  })
})

for (const operation of ['opened', 'reading'] as const) {
  test(`cancel waits for a resumed slice's late ${operation} and prevents publication`, async (t) => {
    await fixture(t, async ({ engine, handles, hooks }) => {
      hooks.readBytes = 128
      const q = engine({ sliceMs: 0 })
      const initial = await q.run(START)
      assert.equal(initial.status, 'paused')
      if (initial.status !== 'paused') return
      const entered = gate()
      const release = gate()
      hooks[operation] = async () => { entered.release(); await release.wait }
      const pending = q.run({ mode: 'resume', queryId: initial.queryId })
      let cancelling: Promise<QueryReply> | undefined
      try {
        await Promise.race([entered.wait, pending.then(() => {
          assert.fail(`resume must reach the controlled ${operation} barrier`)
        })])
        let settled = false
        cancelling = q.run({ mode: 'cancel', queryId: initial.queryId }).then((reply) => {
          settled = true
          return reply
        })
        await setImmediate()
        assert.equal(settled, false, 'cancel must await the slice-local handle cleanup')
        const reads = handles.reduce((n, h) => n + h.reads, 0)
        release.release()
        const cancelled = await cancelling
        assert.ok(cancelled.status === 'error' && cancelled.code === 'UNSUPPORTED_CAPABILITY')
        if (cancelled.status === 'error') assert.equal(cancelled.message, 'cancelled')
        const resumed = await pending
        assert.ok(resumed.status === 'error' && resumed.code === 'CURSOR_EXPIRED', JSON.stringify(resumed))
        assert.equal(handles.reduce((n, h) => n + h.reads, 0), reads)
        closed(handles)
        const partial = await q.run({ mode: 'partial', queryId: initial.queryId })
        assert.ok(partial.status === 'error' && partial.code === 'CURSOR_EXPIRED')
      } finally {
        release.release()
        await pending
        await cancelling
      }
    })
  })
}

test('concurrent resumes share one read, one open, one close, and the same result', async (t) => {
  await fixture(t, async ({ engine, handles, hooks }) => {
    hooks.readBytes = 128
    const q = engine({ sliceMs: 0 })
    const initial = await q.run(START)
    assert.equal(initial.status, 'paused')
    if (initial.status !== 'paused') return
    const entered = gate()
    const release = gate()
    hooks.reading = async () => { entered.release(); await release.wait }
    const beforeReads = handles.reduce((n, h) => n + h.reads, 0)
    const beforeOpens = handles.length
    const first = q.run({ mode: 'resume', queryId: initial.queryId })
    let second: Promise<QueryReply> | undefined
    try {
      await entered.wait
      second = q.run({ mode: 'resume', queryId: initial.queryId })
      await setImmediate()
      assert.equal(handles.reduce((n, h) => n + h.reads, 0) - beforeReads, 1, 'only the singleflight owner may read')
      assert.equal(handles.length - beforeOpens, 1, 'one resumed slice opens one handle')
      release.release()
      assert.deepEqual(await first, await second)
      closed(handles)
    } finally {
      release.release()
      await first
      await second
    }
  })
})

test('a read failure returns its descriptor before reporting an unreadable range', async (t) => {
  await fixture(t, async ({ engine, handles, hooks }) => {
    hooks.reading = async () => { throw new Error('fixture read failure') }
    const reply = await engine().run(START)
    assert.ok(reply.status === 'paused' && reply.reason === 'unreadable')
    closed(handles)
  })
})

test('replacing a paused day file cannot splice its buffered tail into the replacement', async (t) => {
  await fixture(t, async ({ path, engine, handles }) => {
    const q = engine({ sliceMs: 0 })
    const initial = await q.run(START)
    assert.equal(initial.status, 'paused')
    if (initial.status !== 'paused') return
    const replacement = `${path}.replacement`
    await fs.writeFile(replacement, rows(6, 'replacement'), { mode: 0o600 })
    await fs.rename(replacement, path)
    const resumed = await q.run({ mode: 'resume', queryId: initial.queryId })
    assert.ok(resumed.status === 'paused' && !resumed.canResume && resumed.reason === 'unreadable', JSON.stringify(resumed))
    const page = ready(await q.run({ mode: 'partial', queryId: initial.queryId })).page
    assert.equal(page.matchedRequests, 0, 'no buffered row is consumed after the file identity changes')
    closed(handles)
  })
})

for (const operation of ['opened', 'reading'] as const) {
  test(`disposal drains a detail's late ${operation} and refuses later detail disk reads`, async (t) => {
    await fixture(t, async ({ engine, handles, hooks }) => {
      const q = engine()
      const page = ready(await q.run(START)).page
      const ref = page.items[0]?.ref
      assert.ok(ref)
      const entered = gate()
      const release = gate()
      hooks[operation] = async () => { entered.release(); await release.wait }
      const pending = q.detail(ref)
      let disposing: Promise<void> | undefined
      try {
        await entered.wait
        let settled = false
        disposing = Promise.resolve(q.dispose()).then(() => { settled = true })
        await setImmediate()
        assert.equal(settled, false, 'detail must belong to the disposal drain')
        const reads = handles.reduce((n, h) => n + h.reads, 0)
        release.release()
        await disposing
        assert.ok('code' in await pending, 'a revoked detail must not return its row')
        assert.equal(handles.reduce((n, h) => n + h.reads, 0), reads)
        closed(handles)
        const opened = handles.length
        assert.ok('code' in await q.detail(ref))
        assert.equal(handles.length, opened)
      } finally {
        release.release()
        await pending
        await disposing
      }
    })
  })
}

test('an idle paused build expires on the next query without holding or reopening a descriptor', async (t) => {
  await fixture(t, async ({ engine, handles }) => {
    let clock = Date.parse(`${DAY}T12:00:00Z`)
    const q = engine({ sliceMs: 0, ttlMs: 100, now: () => new Date(clock) })
    const initial = await q.run(START)
    assert.equal(initial.status, 'paused')
    if (initial.status !== 'paused') return
    const opens = handles.length
    clock += 101
    const expired = await q.run({ mode: 'resume', queryId: initial.queryId })
    assert.ok(expired.status === 'error' && expired.code === 'CURSOR_EXPIRED', JSON.stringify(expired))
    assert.equal(handles.length, opens, 'an expired build must not reopen its file')
    closed(handles)
  })
})

test('disposal during a detail close drains the handle and revokes the already-read row', async (t) => {
  await fixture(t, async ({ engine, handles, hooks }) => {
    const q = engine()
    const ref = ready(await q.run(START)).page.items[0]?.ref
    assert.ok(ref)
    const entered = gate()
    const release = gate()
    hooks.closing = async () => { entered.release(); await release.wait }
    const pending = q.detail(ref)
    let disposing: Promise<void> | undefined
    try {
      await entered.wait
      assert.notEqual(handles.at(-1)?.handle.fd, -1, 'the detail still owns its closing descriptor')
      let settled = false
      disposing = Promise.resolve(q.dispose()).then(() => { settled = true })
      await setImmediate()
      assert.equal(settled, false, 'dispose must wait for the detail generator finally')
      release.release()
      await disposing
      assert.ok('code' in await pending, 'disposal during close must revoke the already-read row')
      closed(handles)
    } finally {
      release.release()
      await pending
      await disposing
    }
  })
})

for (const action of ['cancel', 'dispose'] as const) {
  test(`${action} during a paused slice close drains the handle and revokes the formed reply`, async (t) => {
    await fixture(t, async ({ engine, handles, hooks }) => {
      hooks.readBytes = 128
      const q = engine({ sliceMs: 0 })
      const initial = await q.run(START)
      assert.equal(initial.status, 'paused')
      if (initial.status !== 'paused') return
      const entered = gate()
      const release = gate()
      hooks.closing = async () => { entered.release(); await release.wait }
      const pending = q.run({ mode: 'resume', queryId: initial.queryId })
      let revoking: Promise<void | QueryReply> | undefined
      try {
        await entered.wait
        assert.notEqual(handles.at(-1)?.handle.fd, -1, 'the slice still owns its closing descriptor')
        let settled = false
        revoking = Promise.resolve(action === 'cancel'
          ? q.run({ mode: 'cancel', queryId: initial.queryId })
          : q.dispose()).then((reply) => { settled = true; return reply })
        await setImmediate()
        assert.equal(settled, false, `${action} must wait for the slice finally`)
        release.release()
        const revoked = await revoking
        if (action === 'cancel') {
          assert.ok(revoked && revoked.status === 'error' && revoked.code === 'UNSUPPORTED_CAPABILITY')
        }
        const reply = await pending
        assert.ok(reply.status === 'error' && reply.code === 'CURSOR_EXPIRED', JSON.stringify(reply))
        closed(handles)
      } finally {
        release.release()
        await pending
        await revoking
      }
    })
  })
}
