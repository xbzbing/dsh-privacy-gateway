import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { QueryEngine, type QueryReply } from '../src/query.ts'
import { dayOf, RecordStore, type MaskRecord } from '../src/records.ts'

const DAY = dayOf(new Date())
const TO = dayOf(new Date(Date.now() + 24 * 3600 * 1000))

interface Fixture {
  stores: RecordStore[]
  engines: QueryEngine[]
}

const fixtures = new Map<string, Fixture>()
const owners = new WeakMap<RecordStore, Fixture>()

function store(dir: string, keepRecords = 2): RecordStore {
  const fixture = fixtures.get(dir) ?? { stores: [], engines: [] }
  fixtures.set(dir, fixture)
  const s = new RecordStore({ dir, keepDays: 30, keepBytes: 1024 * 1024, keepRecords })
  fixture.stores.push(s)
  owners.set(s, fixture)
  return s
}

/** Dispose every query, including unnamed ones, before the store and its directory. */
async function cleanup(dir: string): Promise<void> {
  const fixture = fixtures.get(dir)
  try {
    for (const q of fixture?.engines ?? []) await q.dispose()
    for (const s of fixture?.stores ?? []) await s.close()
  } finally {
    fixtures.delete(dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

/** One record as the engine would write it; `over` carries what a test cares about. */
function row(over: Partial<Omit<MaskRecord, 'key'>> = {}): Omit<MaskRecord, 'key'> {
  return {
    time: new Date().toISOString(),
    tookMs: 1,
    what: 'chat',
    host: 'api.example.com',
    n: 1,
    values: [],
    restored: 0,
    unmapped: 0,
    ...over,
  }
}

function engine(s: RecordStore, over: Partial<ConstructorParameters<typeof QueryEngine>[0]> = {}): QueryEngine {
  const q = new QueryEngine({ store: s, sliceMs: 1000, ttlMs: 60_000, project: (text) => text, ...over })
  owners.get(s)?.engines.push(q)
  return q
}

/** Asks for the next slice until the scan is done. */
async function drain(q: QueryEngine, reply: QueryReply): Promise<QueryReply> {
  let guard = 0
  while (reply.status === 'paused' && reply.canResume && guard++ < 500) {
    reply = await run(q, { mode: 'resume', queryId: reply.queryId })
  }
  return reply
}

/** The last answer, whatever it was. */
async function run(q: QueryEngine, mode: Record<string, unknown>): Promise<QueryReply> {
  return q.run(mode as never)
}

test('a query reaches a record the memory no longer holds, and counts its unknown placeholders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 1)
    s.add(row({ unmapped: 2 }))
    s.add(row())
    s.add(row())
    await s.flush()
    const q = engine(s)
    const reply = await run(q, { mode: 'start', from: DAY, to: TO, event: 'unmapped' })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status === 'ready' || reply.status === 'partial') {
      assert.equal(reply.page.matchedRequests, 1)
      assert.equal(reply.page.unmappedOccurrences, 2)
      assert.equal(reply.page.coverage.scan, 'ready')
      assert.equal(reply.page.items[0]?.unmapped, 2)
    }
  } finally {
    await cleanup(dir)
  }
})

test('a query counts the rows the store read back from disk, once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const first = store(dir, 10)
    first.add(row({ title: 'a', session: 's-1' }))
    first.add(row({ title: 'b', session: 's-2' }))
    first.add(row({ title: 'c', session: 's-1' }))
    await first.flush()
    // a second store over the same days is what a remount builds
    const second = store(dir, 10)
    await second.loaded
    second.add(row({ title: 'd', session: 's-1' }))
    const q = engine(second)
    const all = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(all.status === 'ready' || all.status === 'partial', JSON.stringify(all))
    if (all.status === 'ready' || all.status === 'partial') {
      assert.equal(all.page.matchedRequests, 4)
      assert.equal(all.page.items.length, 4)
    }
    const mine = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', session: 's-1' })
    assert.ok(mine.status === 'ready' || mine.status === 'partial', JSON.stringify(mine))
    if (mine.status === 'ready' || mine.status === 'partial') assert.equal(mine.page.matchedRequests, 3)
  } finally {
    await cleanup(dir)
  }
})

test('a query leaves out a row the memory holds for another day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const first = store(dir, 10)
    first.add(row({ title: 'old', time: yesterday }))
    await first.flush()
    const second = store(dir, 10)
    await second.loaded
    assert.equal(second.recent().length, 1, 'the memory holds the row')
    const q = engine(second)
    const today = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(today.status === 'ready' || today.status === 'partial', JSON.stringify(today))
    if (today.status === 'ready' || today.status === 'partial') assert.equal(today.page.matchedRequests, 0)
  } finally {
    await cleanup(dir)
  }
})

test('a kept row pushed out of the ring during the load is read from disk again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const first = store(dir, 2)
    for (let i = 0; i < 4; i++) first.add(row({ title: `d${i}` }))
    await first.flush()
    const second = store(dir, 2)
    // added before the load has read the days: the ring keeps it and drops the
    // oldest row read back from disk
    second.add(row({ title: 'live' }))
    await second.loaded
    const q = engine(second)
    const reply = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 50 })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status === 'ready' || reply.status === 'partial') assert.equal(reply.page.matchedRequests, 5)
  } finally {
    await cleanup(dir)
  }
})

test('a query answers a page at a time and a cursor does not skip a row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    for (let i = 0; i < 5; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    const q = engine(s)
    const first = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(first.status === 'ready' || first.status === 'partial')
    if (first.status !== 'ready' && first.status !== 'partial') return
    assert.equal(first.page.items.length, 2)
    const cursor = first.page.nextCursor
    assert.ok(cursor)
    const second = await run(q, { mode: 'page', cursor })
    assert.ok(second.status === 'ready' || second.status === 'partial')
    if (second.status !== 'ready' && second.status !== 'partial') return
    assert.equal(second.page.items.length, 2)
    const refs = new Set([...first.page.items, ...second.page.items].map((r) => r.ref))
    assert.equal(refs.size, 4, 'the two pages must not repeat a row')
  } finally {
    await cleanup(dir)
  }
})

test('a page can be asked for by the row it starts at, without walking there', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    for (let i = 0; i < 5; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    const q = engine(s)
    const first = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(first.status === 'ready' || first.status === 'partial')
    if (first.status !== 'ready' && first.status !== 'partial') return
    const snapshotId = first.page.snapshotId
    const byCursor = await run(q, { mode: 'page', cursor: first.page.nextCursor })
    const byRow = await run(q, { mode: 'page', snapshotId, index: 2, limit: 2 })
    assert.ok(byCursor.status === 'ready' || byCursor.status === 'partial')
    assert.ok(byRow.status === 'ready' || byRow.status === 'partial')
    if ((byCursor.status !== 'ready' && byCursor.status !== 'partial') || (byRow.status !== 'ready' && byRow.status !== 'partial')) return
    const refs = (reply: typeof byCursor): string[] => (reply.status === 'ready' || reply.status === 'partial' ? reply.page.items.map((r) => r.ref) : [])
    assert.deepEqual(refs(byRow), refs(byCursor), 'the row asked for is the page a cursor would reach')
  } finally {
    await cleanup(dir)
  }
})

test('a page takes the size asked for, and a cursor keeps the size the snapshot was published with', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    for (let i = 0; i < 6; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    const q = engine(s)
    const first = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(first.status === 'ready' || first.status === 'partial')
    if (first.status !== 'ready' && first.status !== 'partial') return
    const snapshotId = first.page.snapshotId
    const wide = await run(q, { mode: 'page', snapshotId, index: 0, limit: 3 })
    assert.ok(wide.status === 'ready' || wide.status === 'partial')
    if (wide.status !== 'ready' && wide.status !== 'partial') return
    assert.equal(wide.page.items.length, 3)
    const then = await run(q, { mode: 'page', cursor: wide.page.nextCursor })
    assert.ok(then.status === 'ready' || then.status === 'partial')
    if (then.status !== 'ready' && then.status !== 'partial') return
    // the cursor names a row, and the snapshot keeps its own page size
    assert.equal(then.page.items.length, 2)
    // a ref names its build and its place, so a page of another query cannot claim it
    assert.match(then.page.items[0]?.ref ?? '', /^q[0-9a-f]{6}-\d+:r2$/)
  } finally {
    await cleanup(dir)
  }
})

test('a row past the last one reads as an empty page, and a row past the snapshot is gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    for (let i = 0; i < 3; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    const q = engine(s)
    const first = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(first.status === 'ready' || first.status === 'partial')
    if (first.status !== 'ready' && first.status !== 'partial') return
    const snapshotId = first.page.snapshotId
    const end = await run(q, { mode: 'page', snapshotId, index: 3, limit: 20 })
    assert.ok(end.status === 'ready' || end.status === 'partial')
    if (end.status !== 'ready' && end.status !== 'partial') return
    assert.equal(end.page.items.length, 0)
    assert.equal(end.page.nextCursor, undefined)
    const beyond = await run(q, { mode: 'page', snapshotId, index: 4, limit: 20 })
    assert.equal(beyond.status, 'error')
    if (beyond.status === 'error') assert.equal(beyond.code, 'CURSOR_EXPIRED')
    const unknown = await run(q, { mode: 'page', snapshotId: 's9-9', index: 0 })
    assert.equal(unknown.status, 'error')
  } finally {
    await cleanup(dir)
  }
})

test('the snapshot lives while the reader pages, not only until it was published', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    for (let i = 0; i < 5; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    let at = Date.now()
    const q = engine(s, { ttlMs: 30_000, now: () => new Date(at) })
    const first = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(first.status === 'ready' || first.status === 'partial')
    if (first.status !== 'ready' && first.status !== 'partial') return
    const snapshotId = first.page.snapshotId
    // a page read renews the snapshot: 25 s + 25 s past the publish would
    // otherwise be past the 30 s lifetime it started with
    at += 25_000
    assert.equal((await run(q, { mode: 'page', snapshotId, index: 2, limit: 2 })).status, 'ready')
    at += 25_000
    assert.equal((await run(q, { mode: 'page', snapshotId, index: 0, limit: 2 })).status, 'ready')
    // no read for past the renewed lifetime: the snapshot is dropped, and says so
    at += 31_000
    const gone = await run(q, { mode: 'page', snapshotId, index: 0, limit: 2 })
    assert.equal(gone.status, 'error')
    if (gone.status === 'error') assert.equal(gone.code, 'CURSOR_EXPIRED')
  } finally {
    await cleanup(dir)
  }
})

test('a scan that runs out of its slice keeps its place and goes on when asked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 50)
    for (let i = 0; i < 30; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    // a slice of no time at all: every line is a slice of its own
    const q = engine(s, { sliceMs: 0 })
    const started = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.equal(started.status, 'paused', 'a slice of no time leaves the scan for the reader')
    const reply = await drain(q, started)
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status !== 'ready' && reply.status !== 'partial') return
    assert.equal(reply.page.matchedRequests, 30, 'resuming must not count a row twice')
  } finally {
    await cleanup(dir)
  }
})

test('a published page is frozen while the scan goes on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 50)
    for (let i = 0; i < 20; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    const q = engine(s, { sliceMs: 0 })
    const asked = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 5 })
    assert.ok(asked.status === 'paused', JSON.stringify(asked))
    if (asked.status !== 'paused') return
    const part = await run(q, { mode: 'partial', queryId: asked.queryId })
    assert.ok(part.status === 'partial')
    if (part.status !== 'partial') return
    const held = part.page.snapshotId
    const count = part.page.items.length
    // the build goes on, but the page already handed out keeps its rows
    const reply = await drain(q, asked)
    assert.ok(reply.status === 'ready' || reply.status === 'partial')
    if (reply.status !== 'ready' && reply.status !== 'partial') return
    assert.notEqual(reply.page.snapshotId, held, 'a finished scan is a new snapshot')
    // the same row keeps its ref: the build is what names a row, not the snapshot
    assert.equal(reply.page.items[0]?.ref, part.page.items[0]?.ref, 'one row keeps one ref across the two snapshots of a query')
    const again = await run(q, { mode: 'page', cursor: '' })
    assert.ok(again.status === 'error', 'an empty cursor is refused')
    const kept = await q.detail(part.page.items[0]?.ref ?? '')
    assert.ok('row' in kept, 'the frozen page still answers for its rows')
    assert.ok(count > 0)
  } finally {
    await cleanup(dir)
  }
})

test('a rewritten line answers SNAPSHOT_INVALIDATED rather than another row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    // nothing kept in memory: the row is only on disk, so a rewrite is the
    // only thing that can answer for it
    const s = store(dir, 0)
    s.add(row({ title: 'first' }))
    await s.flush()
    const q = engine(s)
    const reply = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(reply.status === 'ready' || reply.status === 'partial')
    if (reply.status !== 'ready' && reply.status !== 'partial') return
    const ref = reply.page.items[0]?.ref ?? ''
    const file = join(dir, `${DAY}.jsonl`)
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '')
    // the same length, another row: a byte-level check would not notice
    writeFileSync(file, lines.map((l) => l.replace('first', 'secon')).join('\n') + '\n')
    const found = await q.detail(ref)
    assert.ok('code' in found, 'a changed line must not answer for the old row')
    assert.equal(found.code, 'SNAPSHOT_INVALIDATED')
  } finally {
    await cleanup(dir)
  }
})

test('a mode that names the wrong fields is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const q = engine(store(dir))
    for (const mode of [
      { mode: 'start', from: '2026-13-01', to: TO, event: 'all' },
      { mode: 'start', from: '2020-02-30', to: TO, event: 'all' },
      { mode: 'start', from: DAY, to: TO, event: 'everything' },
      { mode: 'start', from: TO, to: DAY, event: 'all' },
      { mode: 'page', cursor: '' },
      { mode: 'page' },
      { mode: 'page', snapshotId: 's1-1' },
      { mode: 'page', cursor: 'abc', snapshotId: 's1-1', index: 0 },
      { mode: 'page', snapshotId: 's1-1', index: -1 },
      { mode: 'page', snapshotId: 's1-1', index: 0, limit: 0 },
      { mode: 'page', snapshotId: 's1-1', index: 0, limit: 201 },
      { mode: 'resume' },
      { mode: 'nonsense' },
    ]) {
      const reply = await run(q, mode)
      assert.equal(reply.status, 'error', JSON.stringify(mode))
    }
    const missing = await run(q, { mode: 'poll', queryId: 'nope' })
    assert.equal(missing.status, 'error')
  } finally {
    await cleanup(dir)
  }
})

test('a busy range keeps summaries rather than records, and stops with a reason when it cannot hold them all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 1)
    for (let i = 0; i < 6; i++) s.add(row({ n: i + 1 }))
    await s.flush()
    // the cap is a count of what the page needs, so a small one still stops the scan
    const capped = await run(engine(s, { maxCandidates: 3 }), { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(capped.status === 'paused', JSON.stringify(capped))
    if (capped.status !== 'paused') return
    assert.equal(capped.canResume, false)
    assert.equal(capped.reason, 'too-many-matches')

    const q = engine(s)
    let reply = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status !== 'ready' && reply.status !== 'partial') return
    assert.equal(reply.page.matchedRequests, 6)
    // a summary, not the record with its values and context
    assert.equal(reply.page.items.length, 2)
    assert.equal('values' in (reply.page.items[0] as object), false)
    const seen = reply.page.items.map((i) => i.key)
    let cursor = reply.page.nextCursor
    while (cursor !== undefined) {
      const next = await run(q, { mode: 'page', cursor })
      assert.ok(next.status === 'ready' || next.status === 'partial', JSON.stringify(next))
      if (next.status !== 'ready' && next.status !== 'partial') return
      for (const item of next.page.items) {
        assert.equal('values' in (item as object), false)
        seen.push(item.key)
      }
      cursor = next.page.nextCursor
    }
    assert.equal(seen.length, 6, 'every row is reachable a page at a time')
  } finally {
    await cleanup(dir)
  }
})

test('a ref of one query never opens a row of another at the same place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    // both rows live in memory, so a ref answers with the row itself and the
    // test reads which of the two it is
    const s = store(dir, 10)
    s.add(row({ session: 's1', title: 'one' }))
    s.add(row({ session: 's2', title: 'two' }))
    await s.flush()
    const q = engine(s)
    const one = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', session: 's1' })
    const two = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', session: 's2' })
    assert.ok(one.status === 'ready' || one.status === 'partial', JSON.stringify(one))
    assert.ok(two.status === 'ready' || two.status === 'partial', JSON.stringify(two))
    if (one.status !== 'ready' && one.status !== 'partial') return
    if (two.status !== 'ready' && two.status !== 'partial') return
    const a = one.page.items[0]?.ref ?? ''
    const b = two.page.items[0]?.ref ?? ''
    assert.notEqual(a, b, 'two snapshots never name a row the same way')
    const openA = await q.detail(a)
    const openB = await q.detail(b)
    assert.ok('row' in openA && 'row' in openB)
    if (!('row' in openA) || !('row' in openB)) return
    assert.equal(openA.row.session, 's1')
    assert.equal(openB.row.session, 's2')
  } finally {
    await cleanup(dir)
  }
})

test('a ref from before a remount opens nothing in the new host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    s.add(row({ session: 's1', title: 'one' }))
    await s.flush()
    const before = await run(engine(s), { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(before.status === 'ready' || before.status === 'partial', JSON.stringify(before))
    if (before.status !== 'ready' && before.status !== 'partial') return
    const old = before.page.items[0]?.ref ?? ''
    // a remount builds a new engine over the same files: its first query must
    // not answer for the row the old page still holds
    const after = engine(s)
    const now = await run(after, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(now.status === 'ready' || now.status === 'partial', JSON.stringify(now))
    if (now.status !== 'ready' && now.status !== 'partial') return
    assert.notEqual(now.page.items[0]?.ref, old)
    const opened = await after.detail(old)
    assert.ok('code' in opened && opened.code === 'RECORD_UNAVAILABLE', JSON.stringify(opened))
  } finally {
    await cleanup(dir)
  }
})

test('the live cap counts snapshots, so a reader who keeps querying does not pile them up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    s.add(row({ title: 'one' }))
    await s.flush()
    // a long life, so only the cap can drop the first snapshot
    const q = engine(s, { maxLive: 1, ttlMs: 3_600_000 })
    const one = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    const two = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(one.status === 'ready' || one.status === 'partial', JSON.stringify(one))
    assert.ok(two.status === 'ready' || two.status === 'partial', JSON.stringify(two))
    if (one.status !== 'ready' && one.status !== 'partial') return
    if (two.status !== 'ready' && two.status !== 'partial') return
    assert.notEqual(one.page.snapshotId, two.page.snapshotId)
    const dropped = await run(q, { mode: 'page', snapshotId: one.page.snapshotId, index: 0 })
    assert.ok(dropped.status === 'error' && dropped.code === 'CURSOR_EXPIRED', JSON.stringify(dropped))
    const kept = await run(q, { mode: 'page', snapshotId: two.page.snapshotId, index: 0 })
    assert.ok(kept.status === 'ready' || kept.status === 'partial', JSON.stringify(kept))
  } finally {
    await cleanup(dir)
  }
})

test('the cap drops a waiting build before a snapshot a reader holds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 50)
    for (let i = 0; i < 20; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    // a slice of no time leaves every scan paused, so a build keeps waiting
    const q = engine(s, { sliceMs: 0, maxLive: 2 })
    const asked = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 5 })
    assert.ok(asked.status === 'paused', JSON.stringify(asked))
    if (asked.status !== 'paused') return
    const part = await run(q, { mode: 'partial', queryId: asked.queryId })
    assert.ok(part.status === 'partial')
    if (part.status !== 'partial') return
    // one build waits and one snapshot is held, so the next queries are over the cap
    await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 5 })
    await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 5 })
    const resume = await run(q, { mode: 'resume', queryId: asked.queryId })
    assert.ok(resume.status === 'error' && resume.code === 'CURSOR_EXPIRED', JSON.stringify(resume))
    // the snapshot the reader may still be looking at is kept
    const kept = await run(q, { mode: 'page', snapshotId: part.page.snapshotId, index: 0 })
    assert.ok(kept.status === 'ready' || kept.status === 'partial', JSON.stringify(kept))
  } finally {
    await cleanup(dir)
  }
})

test('the cap drops the snapshot nobody has read lately, not the one just published', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    s.add(row({ title: 'one' }))
    await s.flush()
    // a clock the test moves: an expiry only tells one snapshot from another if time passes
    let clock = Date.parse('2026-12-01T00:00:00Z')
    const q = engine(s, { maxLive: 2, ttlMs: 3_600_000, now: () => new Date(clock) })
    const a = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    clock += 1000
    const b = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(a.status === 'ready' || a.status === 'partial', JSON.stringify(a))
    assert.ok(b.status === 'ready' || b.status === 'partial', JSON.stringify(b))
    if (a.status !== 'ready' && a.status !== 'partial') return
    if (b.status !== 'ready' && b.status !== 'partial') return
    // the reader opens A again: its expiry now comes after B's
    clock += 1000
    const seen = await run(q, { mode: 'page', snapshotId: a.page.snapshotId, index: 0 })
    assert.ok(seen.status === 'ready' || seen.status === 'partial', JSON.stringify(seen))
    // a third snapshot puts the cap over: the one read least recently goes
    clock += 1000
    const c = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(c.status === 'ready' || c.status === 'partial', JSON.stringify(c))
    const gone = await run(q, { mode: 'page', snapshotId: b.page.snapshotId, index: 0 })
    assert.ok(gone.status === 'error' && gone.code === 'CURSOR_EXPIRED', JSON.stringify(gone))
    const kept = await run(q, { mode: 'page', snapshotId: a.page.snapshotId, index: 0 })
    assert.ok(kept.status === 'ready' || kept.status === 'partial', JSON.stringify(kept))
  } finally {
    await cleanup(dir)
  }
})

test('a cap of zero still holds the page it just published', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    for (let i = 0; i < 3; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    // a host that holds nothing could not answer the page it just published,
    // so a count of nothing reads as one rather than as none
    const clock = Date.parse('2026-12-01T00:00:00Z')
    const q = engine(s, { maxLive: 0, ttlMs: 0, now: () => new Date(clock) })
    const reply = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all', limit: 2 })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status !== 'ready' && reply.status !== 'partial') return
    assert.equal(reply.page.items.length, 2, 'the page keeps the size asked for')
    assert.notEqual(reply.page.nextCursor, undefined)
    const next = await run(q, { mode: 'page', snapshotId: reply.page.snapshotId, index: 2, limit: 2 })
    assert.ok(next.status === 'ready' || next.status === 'partial', JSON.stringify(next))
  } finally {
    await cleanup(dir)
  }
})

test('a query that names no page size gets the list default of 20', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 30)
    for (let i = 0; i < 25; i++) s.add(row({ title: `t${i}` }))
    await s.flush()
    const q = engine(s)
    const reply = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status !== 'ready' && reply.status !== 'partial') return
    assert.equal(reply.page.items.length, 20)
    assert.equal(reply.page.matchedRequests, 25)
    assert.notEqual(reply.page.nextCursor, undefined, 'the rows past the first page are reachable')
  } finally {
    await cleanup(dir)
  }
})

test('the counts a page reports are the rows it holds, even where the candidate cap drops one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-query-'))
  try {
    const s = store(dir, 10)
    // three rows, the last one carrying an unknown placeholder and a tool call:
    // the cap below keeps two, so a count kept beside the rows would report three
    s.add(row())
    s.add(row())
    s.add(row({ unmapped: 3, exfil: 1, exfilHosts: ['evil.invalid'] }))
    await s.flush()
    const q = engine(s, { maxCandidates: 2 })
    const stopped = await run(q, { mode: 'start', from: DAY, to: TO, event: 'all' })
    assert.equal(stopped.status, 'paused')
    assert.ok(stopped.status === 'paused' && stopped.reason === 'too-many-matches')
    // the rows the scan kept are the ones a partial page shows, and the counts
    // it reports have to describe those rows and no others
    const reply = await run(q, { mode: 'partial', queryId: (stopped as { queryId: string }).queryId })
    assert.ok(reply.status === 'ready' || reply.status === 'partial', JSON.stringify(reply))
    if (reply.status === 'ready' || reply.status === 'partial') {
      assert.equal(reply.page.items.length, 2)
      assert.equal(reply.page.matchedRequests, reply.page.items.length)
      assert.equal(reply.page.unmappedOccurrences, reply.page.items.reduce((n, item) => n + item.unmapped, 0))
      assert.equal(reply.page.riskMatches, reply.page.items.filter((item) => item.exfil > 0).length)
      assert.ok(reply.page.coverage.reasons.includes('too-many-matches'))
    }
  } finally {
    await cleanup(dir)
  }
})
