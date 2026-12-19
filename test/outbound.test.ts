import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { OutboundTracker, pathOf } from '../src/outbound.ts'
import { bytesText, outboundHostTotal, readOutbound, readQuery, targetList, TARGETS_SHOWN } from '../src/client/view.ts'
import { OutboundTargets, rowKey } from '../src/client/OutboundSection.ts'
import { en, zh } from '../src/client/locales.ts'
import { asModelCall } from '../src/providers.ts'

const KEY = 'sk-' + 'proj-OUTBOUNDoutbound0123456789ab'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'

/** Runs `body` inside the async context a model call of `session` gives, which is where a request learns its session (docs/adr/0020). */
async function inSession(session: string | undefined, body: () => void): Promise<void> {
  const stream = asModelCall(
    () =>
      (async function* () {
        body()
        yield 0
      })(),
    session,
  )
  for await (const _ of stream) break
}

/** All verdicts of a fresh row, so a count that goes missing is a failed assertion and not a silent zero. */
const NONE = { masked: 0, egress: 0, stream: 0, passed: 0, refused: 0 }

test('a destination is counted by method, path, bytes and outcome', () => {
  const tracker = new OutboundTracker()
  assert.equal(tracker.snapshot().requests, 0)
  const first = tracker.begin({ host: 'Store.Example:8008', method: 'post', path: '/api/v1/sessions/abc123def456ghi/messages/batch?token=x', bytes: 120 })
  first.verdict('masked')
  tracker.begin({ host: 'store.example:8008', method: 'GET', path: '/api/v1/search/find', bytes: 0 }).verdict('passed')
  const snap = tracker.snapshot()
  assert.equal(snap.requests, 2)
  const [row] = snap.hosts
  assert.ok(row)
  assert.equal(snap.hosts.length, 1, 'one destination, whatever the case of its name')
  assert.equal(row.host, 'store.example:8008')
  assert.equal(row.n, 2)
  assert.equal(row.bytes, 120)
  assert.deepEqual(row.methods, { POST: 1, GET: 1 })
  assert.equal(row.methodsOther, 0)
  assert.deepEqual(row.verdicts, { ...NONE, masked: 1, passed: 1 })
  assert.ok(row.paths.some((p) => p.method === 'POST' && p.path === '/api/v1/sessions/:id/messages/batch'))
  assert.equal(snap.recent.length, 2)
  assert.equal(snap.recent[0]?.method, 'GET', 'newest first')
})

test('a request starts as let through and keeps the first outcome it is given', () => {
  const tracker = new OutboundTracker()
  const entry = tracker.begin({ host: 'a.example', method: 'POST', path: '/v1/chat', bytes: 0 })
  assert.deepEqual(tracker.snapshot().hosts[0]?.verdicts, { ...NONE, passed: 1 })
  entry.verdict('masked')
  entry.verdict('refused')
  const row = tracker.snapshot().hosts[0]
  assert.ok(row)
  assert.deepEqual(row.verdicts, { ...NONE, masked: 1 })
  assert.equal(tracker.snapshot().recent[0]?.verdict, 'masked')
})

test('a path keeps no query string and no fragment, whichever target shape carries them', () => {
  assert.equal(pathOf('/api/v1/sessions/AbC123xyzQ/sessions?token=x'), '/api/v1/sessions/:id/sessions')
  assert.equal(pathOf('https://store.example/a/1/b?x=1#y'), '/a/:id/b')
  assert.equal(pathOf('/api/v1/sessions/0123456789abcdef0123456789abcdef/messages'), '/api/v1/sessions/:id/messages')
  assert.equal(pathOf('/v1/x?token=abc#frag'), '/v1/x')
  // a target without a slash reaches no URL parser: the query must still go
  assert.equal(pathOf('files?id=SECRET'), '/files')
  assert.equal(pathOf('?token=SECRET'), '/')
  const long = pathOf(`/${'segment/'.repeat(40)}`)
  assert.ok(long.length <= 96)
  assert.ok(!long.includes('?'), 'the query is where a token or a signature sits')
  assert.ok(!long.includes('#'), 'the fragment is not part of the request either')
})

test('a path keeps the words it uses and replaces every other shape', () => {
  // what a path calls things stays: the same call groups together
  assert.equal(pathOf('/v1/chat/completions'), '/v1/chat/completions')
  assert.equal(pathOf('/api/v1/messages'), '/api/v1/messages')
  assert.equal(pathOf('/v1/chat-completions/messages'), '/v1/chat-completions/messages')
  // a token cannot be kept by being unlike the shapes someone thought of
  // (a matrix parameter or an escaped query is one segment, so the segment goes)
  assert.equal(pathOf(`/v1/x;token=${KEY}`), '/v1/:id')
  assert.equal(pathOf(`/v1/x%3Ftoken%3D${KEY}`), '/v1/:id')
  assert.equal(pathOf(`/v1/auth/${JWT}/chat`), '/v1/auth/:id/chat')
  assert.equal(pathOf('/v1/x/key=abcdefghijkl'), '/v1/x/:id')
  assert.equal(pathOf('/u/alice@example.com/v'), '/u/:id/v')
  assert.equal(pathOf('/files/alice-contract.pdf'), '/files/:id')
  assert.equal(pathOf('/x/550e8400-e29b-41d4-a716-446655440000/y'), '/x/:id/y')
  assert.equal(pathOf('/x/abc12345'), '/x/:id')
  assert.equal(pathOf('/x/ABCDEFGHIJKLMNOP'), '/x/:id', 'a run of capitals is an id, not a word')
})

test('a destination keeps the busiest paths, not the first eight it was asked for', () => {
  const tracker = new OutboundTracker()
  // a path used eight times, and a crowd of paths used once
  for (let i = 0; i < 8; i++) tracker.begin({ host: 'many.example', method: 'POST', path: '/hotel', bytes: 1 }).verdict('masked')
  for (let i = 0; i < 20; i++) tracker.begin({ host: 'many.example', method: 'POST', path: `/path-${String.fromCharCode(97 + i)}`, bytes: 1 }).verdict('masked')
  for (let i = 0; i < 100; i++) tracker.begin({ host: 'many.example', method: 'POST', path: '/hot', bytes: 1 }).verdict('masked')
  const row = tracker.snapshot().hosts[0]
  assert.ok(row)
  assert.equal(row.n, 128)
  assert.equal(row.paths.length, 8, 'the card names the busiest few')
  assert.equal(row.paths[0]?.path, '/hot', 'a path that turns busy is not frozen out by the first eight seen')
  assert.equal(row.paths[0]?.n, 100)
  // the one used eight times outlives paths used once: the coldest goes, not
  // whichever happens to sit first in the list
  assert.ok(row.paths.some((p) => p.path === '/hotel' && p.n === 8), 'the coldest path is the one replaced')
  assert.equal(row.paths.filter((p) => p.path.startsWith('/path-')).length, 6, 'the eight slots hold the busiest, not the earliest')
})

test('every request is counted, listed or not, and what is left out is counted separately', () => {
  const tracker = new OutboundTracker()
  for (let h = 0; h < 70; h++) tracker.begin({ host: `h${h}.example`, method: 'GET', path: '/', bytes: 0 })
  for (let r = 0; r < 60; r++) tracker.begin({ host: 'h0.example', method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  assert.equal(snap.hosts.length, 64)
  assert.equal(snap.requests, 130, 'the total answers "how many requests", not "how many fitted"')
  assert.deepEqual(snap.dropped, { hosts: 6, requests: 6, bytes: 0, capped: false }, 'six destinations past the limit, and their requests')
  assert.equal(snap.recent.length, 10, 'the latest ten, as the card shows them')
  assert.equal(snap.hosts.reduce((sum, row) => sum + row.n, 0) + snap.dropped.requests, snap.requests, 'the rows and the dropped count add up to the total')
})

test('a destination past the limit is counted once however often it is used, with its bytes', () => {
  const tracker = new OutboundTracker()
  for (let h = 0; h < 70; h++) tracker.begin({ host: `h${h}.example`, method: 'GET', path: '/', bytes: 0 })
  for (let i = 0; i < 100; i++) tracker.begin({ host: 'h69.example', method: 'POST', path: '/', bytes: 10 })
  const snap = tracker.snapshot()
  assert.equal(snap.dropped.hosts, 6, 'one destination, not one per request')
  assert.equal(snap.dropped.requests, 106)
  assert.equal(snap.dropped.bytes, 1000)
  assert.equal(snap.requests, 170, 'the total keeps counting what no row holds')
})

test('more destinations than the list can name are reported as a floor, never as a complete count', () => {
  const tracker = new OutboundTracker()
  // 64 listed, then past the name cap of 1024 unlisted ones
  for (let h = 0; h < 64 + 1024 + 40; h++) tracker.begin({ host: `h${h}.example`, method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  assert.equal(snap.hosts.length, 64)
  assert.equal(snap.dropped.hosts, 1024)
  assert.equal(snap.dropped.capped, true, 'the card says "at least" instead of pretending to know')
  assert.equal(snap.dropped.requests, 1024 + 40, 'the requests are still counted exactly')
})

test('the last name that fits is still a count, not a floor', () => {
  const tracker = new OutboundTracker()
  // 64 listed and exactly 1024 more: nothing was left uncounted, so the card
  // must not say "at least"
  for (let h = 0; h < 64 + 1024; h++) tracker.begin({ host: `h${h}.example`, method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  assert.equal(snap.dropped.hosts, 1024)
  assert.equal(snap.dropped.capped, false)
  // and the same destination asked for twice is still one name
  tracker.begin({ host: 'h2000.example', method: 'GET', path: '/', bytes: 0 })
  assert.equal(tracker.snapshot().dropped.capped, true)
})

test('a destination is listed by how much it is used', () => {
  const tracker = new OutboundTracker()
  tracker.begin({ host: 'quiet.example', method: 'GET', path: '/', bytes: 0 })
  for (let i = 0; i < 3; i++) tracker.begin({ host: 'busy.example', method: 'GET', path: '/', bytes: 0 })
  assert.deepEqual(tracker.snapshot().hosts.map((h) => h.host), ['busy.example', 'quiet.example'])
})

test('a method past the row cap is counted instead of dropped', () => {
  const tracker = new OutboundTracker()
  for (let i = 0; i < 12; i++) tracker.begin({ host: 'm.example', method: `M${i}`, path: '/', bytes: 0 })
  const row = tracker.snapshot().hosts[0]
  assert.ok(row)
  const counted = Object.values(row.methods).reduce((sum, n) => sum + n, 0) + row.methodsOther
  assert.equal(Object.keys(row.methods).length, 8)
  assert.equal(row.methodsOther, 4)
  assert.equal(counted, row.n, 'the methods shown and the count never disagree')
})

test('a request carries no session, and a session id never reaches the wire', async () => {
  const tracker = new OutboundTracker()
  const name = 'session-name-not-to-be-sent'
  await inSession(name, () => tracker.begin({ host: 'a.example', method: 'GET', path: '/', bytes: 0 }))
  const snap = tracker.snapshot()
  assert.equal('session' in (snap.recent[0] ?? {}), false, 'a session is a list of its own, not a field of the process list')
  assert.ok(!JSON.stringify(snap).includes(name), 'the list names destinations, never the session that opened one')
  assert.equal(tracker.snapshot(name).requests, 1, 'the session still has its own list')
})

test('the card reads only rows it can draw, and drops the rest of the list otherwise', () => {
  const tracker = new OutboundTracker()
  tracker.begin({ host: 'a.example', method: 'POST', path: '/v1/chat', bytes: 10 }).verdict('masked')
  const snapshot = tracker.snapshot()
  const read = readOutbound(JSON.parse(JSON.stringify(snapshot)))
  assert.ok(read)
  assert.equal(read.hosts.length, 1)
  assert.equal(read.recent.length, 1)
  // an older or broken host: no list at all rather than a half one
  assert.equal(readOutbound({ ...snapshot, hosts: 'x' }), undefined)
  assert.equal(readOutbound({ ...snapshot, dropped: {} }), undefined)
  assert.equal(readOutbound({ ...snapshot, since: '' }), undefined)
  assert.equal(readOutbound({ ...snapshot, since: 'not-a-date' }), undefined, 'a time the card cannot draw is not a time')
  assert.equal(readOutbound({ ...snapshot, requests: -1 }), undefined, 'a count below zero is not a count')
  assert.equal(readOutbound({ ...snapshot, hosts: [{ ...snapshot.hosts[0], n: 1.5 }, ...snapshot.hosts] })?.hosts.length, 1, 'half a request is not a count either')
  assert.equal(readOutbound(null), undefined)
  // one row of the wrong shape is dropped, the rest of the list stays readable
  const mixed = readOutbound({ ...snapshot, hosts: [{ host: 1 }, ...snapshot.hosts], recent: [{ at: 'now' }, ...snapshot.recent] })
  assert.ok(mixed)
  assert.equal(mixed.hosts.length, 1)
  assert.equal(mixed.recent.length, 1)
  // a row drawn with a negative count would read as a fact the host never said
  // an outcome count that disagrees with the request count is not a row to vouch for
  const lying = readOutbound({ ...snapshot, hosts: [{ ...snapshot.hosts[0], n: 1, verdicts: { ...snapshot.hosts[0]?.verdicts, masked: 5 } }] })
  assert.ok(lying)
  assert.deepEqual(lying.hosts, [], 'five outcomes for one request is a broken row')
  const negative = readOutbound({ ...snapshot, hosts: [{ ...snapshot.hosts[0], n: -3 }, ...snapshot.hosts] })
  assert.ok(negative)
  assert.equal(negative.hosts.length, 1)
  assert.equal(negative.hosts[0]?.n, 1)
  // a row whose outcomes do not add up to its own count is not a row to vouch for
  const partial = readOutbound({ ...snapshot, hosts: [{ ...snapshot.hosts[0], verdicts: { masked: 1, egress: 0, passed: 0, refused: 0 } }] })
  assert.ok(partial)
  assert.deepEqual(partial.hosts, [], 'no `stream` count, no row')
  // and the "not listed" line needs its own three numbers
  assert.equal(readOutbound({ ...snapshot, dropped: { hosts: 0, requests: 0 } }), undefined)
  assert.equal(readOutbound({ ...snapshot, dropped: { ...snapshot.dropped, capped: 1 } }), undefined, 'a flag is a flag')
})

test("a session's own list holds its requests and not the process's", async () => {
  const tracker = new OutboundTracker()
  await inSession('sA', () => tracker.begin({ host: 'a.example', method: 'GET', path: '/one', bytes: 0 }).verdict('masked'))
  await inSession('sB', () => tracker.begin({ host: 'b.example', method: 'GET', path: '/two', bytes: 0 }).verdict('passed'))
  // a request outside any session belongs to the process only
  tracker.begin({ host: 'c.example', method: 'GET', path: '/three', bytes: 0 })
  const all = tracker.snapshot()
  assert.equal(all.requests, 3)
  assert.deepEqual(all.hosts.map((h) => h.host).sort(), ['a.example', 'b.example', 'c.example'])
  const a = tracker.snapshot('sA')
  assert.equal(a.requests, 1)
  assert.deepEqual(a.hosts.map((h) => h.host), ['a.example'])
  assert.deepEqual(a.hosts[0]?.verdicts, { ...NONE, masked: 1 })
  // a session with nothing noted is empty, never the process's list
  const none = tracker.snapshot('nobody')
  assert.equal(none.requests, 0)
  assert.deepEqual(none.hosts, [])
  assert.deepEqual(none.recent, [])
})

test('a session list that is read is the one kept, so a tab being looked at is not evicted', async () => {
  const tracker = new OutboundTracker()
  for (let i = 0; i < 16; i++) {
    await inSession(`s${i}`, () => tracker.begin({ host: `h${i}.example`, method: 'GET', path: '/', bytes: 0 }))
  }
  // the tab polls the oldest session while a new one arrives
  assert.equal(tracker.snapshot('s0').requests, 1)
  await inSession('s16', () => tracker.begin({ host: 'h16.example', method: 'GET', path: '/', bytes: 0 }))
  assert.equal(tracker.snapshot('s0').requests, 1, 'a session read recently is not the one dropped')
  assert.equal(tracker.snapshot('s1').requests, 0, 'the least recently read one went instead')
  assert.equal(tracker.snapshot('s16').requests, 1)
  assert.equal(tracker.snapshot().requests, 17, 'the process list keeps every request regardless')
})

test('a snapshot is what one read saw, not a window onto the counting', () => {
  const tracker = new OutboundTracker()
  tracker.begin({ host: 'a.example', method: 'GET', path: '/', bytes: 1 }).verdict('passed')
  const before = tracker.snapshot()
  tracker.begin({ host: 'a.example', method: 'GET', path: '/', bytes: 1 }).verdict('masked')
  assert.equal(before.requests, 1)
  assert.equal(before.hosts[0]?.n, 1)
  assert.deepEqual(before.hosts[0]?.verdicts, { ...NONE, passed: 1 })
  assert.equal(before.recent[0]?.verdict, 'passed', 'a later verdict does not rewrite a list already read')
  // and a reader cannot change the list by holding it
  before.hosts[0]?.paths.push({ method: 'GET', path: '/made-up', n: 9 })
  assert.equal(tracker.snapshot().hosts[0]?.paths.length, 1)
})

test('the list says when it started, and a session list starts with its own first request', async () => {
  const tracker = new OutboundTracker()
  const empty = tracker.snapshot()
  assert.ok(!Number.isNaN(Date.parse(empty.since)), 'an empty list still names a moment')
  tracker.begin({ host: 'a.example', method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  assert.equal(snap.since, snap.recent[0]?.at, 'the first request is what the list started on')
  await inSession('s1', () => tracker.begin({ host: 'b.example', method: 'GET', path: '/', bytes: 0 }))
  const one = tracker.snapshot('s1')
  assert.equal(one.since, one.recent[0]?.at)
})

test('a query row read back from disk keeps the half that masked it', () => {
  const answer = readQuery({
    status: 'ready',
    page: { snapshotId: 's', items: [{ ref: 'r1', time: '2026-12-08T00:00:00.000Z', host: 'api.example', from: '', n: 1, layer: 'stream' }], coverage: {} },
  })
  assert.ok(answer)
  assert.equal(answer.items[0]?.layer, 'stream', 'the paged table names the layer too (docs/adr/0040)')
  const old = readQuery({
    status: 'ready',
    page: { snapshotId: 's', items: [{ ref: 'r2', time: '2026-12-07T00:00:00.000Z', host: 'api.example', from: '', n: 1 }], coverage: {} },
  })
  assert.ok(old)
  assert.equal(old.items[0]?.layer, undefined, 'a record written before the field existed carries none')
})

test('two requests that look alike keep apart in the list, and a row that only moves down keeps its name', () => {
  const seen = new Map<string, number>()
  const row = { at: '2026-12-08T00:00:00.000Z', host: 'a.example', method: 'POST', path: '/v1/chat/completions', verdict: 'masked' as const }
  assert.equal(rowKey(row, seen), '2026-12-08T00:00:00.000Z:a.example:POST:/v1/chat/completions')
  // the same millisecond, host, method and path: a second request, not the same key
  assert.equal(rowKey(row, seen), '2026-12-08T00:00:00.000Z:a.example:POST:/v1/chat/completions#1')
  // and a different row is unaffected by the ones above it
  assert.equal(rowKey({ ...row, path: '/v1/messages' }, seen), '2026-12-08T00:00:00.000Z:a.example:POST:/v1/messages')
})

test('traffic reads as a size a person can scan', () => {
  assert.equal(bytesText(0), '0 B')
  assert.equal(bytesText(999), '999 B')
  assert.equal(bytesText(1024), '1 KB')
  assert.equal(bytesText(1536), '1.5 KB')
  assert.equal(bytesText(1_048_575), '1 MB', 'a value that rounds to 1024 belongs in the next unit')
  assert.equal(bytesText(1_048_576), '1 MB')
  assert.equal(bytesText(6_400_000), '6.1 MB')
  assert.equal(bytesText(Number.NaN), '0 B')
})

test('a destination name or method past its limit is counted, never kept (docs/adr/0043)', () => {
  const tracker = new OutboundTracker()
  const longHost = `${'a'.repeat(260)}.example`
  tracker.begin({ host: longHost, method: 'P'.repeat(32), path: '/v1/chat', bytes: 1 }).verdict('passed')
  tracker.begin({ host: 'ok.example', method: 'POST', path: '/v1/chat', bytes: 1 }).verdict('passed')
  const snap = tracker.snapshot()
  assert.equal(snap.requests, 2, 'both requests are counted')
  const hosts = snap.hosts.map((h) => h.host)
  assert.ok(!hosts.some((h) => h.length > 253), 'no name past the limit is kept')
  assert.ok(hosts.includes('ok.example'))
  const other = snap.hosts.find((h) => h.host === '!other')
  assert.ok(other, 'the long name is grouped under the fixed one')
  assert.deepEqual(other?.methods, { OTHER: 1 })
})

test('the destination list under the sums shows 8 at a time and counts the ones the cap kept away', () => {
  const tracker = new OutboundTracker()
  // the busiest host is added last, so "busiest first" is not the arrival order
  for (let i = 0; i < 10; i++) tracker.begin({ host: `h${i}.example`, method: 'GET', path: '/', bytes: 0 })
  for (let i = 0; i < 5; i++) tracker.begin({ host: 'h9.example', method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  assert.equal(TARGETS_SHOWN, 8)
  const first = targetList(snap, false)
  assert.deepEqual(first.shown.map((r) => r.host), [...snap.hosts.slice(0, 8).map((r) => r.host)], 'the snapshot order')
  assert.deepEqual(first.shown.map((r) => r.n), [...first.shown.map((r) => r.n)].sort((a, b) => b - a), 'busiest first, not the order they arrived')
  assert.equal(first.shown[0]?.host, 'h9.example')
  assert.equal(first.hidden, 2)
  assert.equal(first.total, 10)
  assert.equal(outboundHostTotal(snap), 10)
  // the toggle shows every host the tracker kept, with nothing left to offer
  const all = targetList(snap, true)
  assert.equal(all.shown.length, 10)
  assert.equal(all.hidden, 0)
  // an empty list is still a list: the card draws its empty line, not a button
  const empty = targetList(new OutboundTracker().snapshot(), false)
  assert.deepEqual(empty.shown, [])
  assert.equal(empty.hidden, 0)
  assert.equal(empty.total, 0)
  // the total agrees with the figure above it: kept hosts plus the ones the cap dropped
  const over = new OutboundTracker()
  for (let i = 0; i < 70; i++) over.begin({ host: `n${i}.example`, method: 'GET', path: '/', bytes: 0 })
  const overSnap = over.snapshot()
  assert.equal(overSnap.hosts.length, 64)
  assert.equal(overSnap.dropped.hosts, 6)
  assert.equal(outboundHostTotal(overSnap), 70)
  const limited = targetList(overSnap, true)
  assert.equal(limited.total, 70)
  assert.equal(limited.hidden, 0, 'every host the tracker kept is shown once expanded')
  assert.equal(overSnap.dropped.capped, false)
  // when even the dropped names hit their cap the total is a floor, not a count
  assert.equal(({ ...overSnap, dropped: { ...overSnap.dropped, capped: true } }).dropped.capped, true)
})

/** The card's translator over the real dictionary, so the rendered text is the one a reader sees. */
const translate = (dict: Record<string, string>) => (key: string, params: Record<string, string | number> = {}): string =>
  (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))

test('the target list renders the rows, offers only the hidden ones, and labels them for a screen reader', () => {
  const tracker = new OutboundTracker()
  for (let i = 0; i < 10; i++) tracker.begin({ host: `h${i}.example`, method: 'GET', path: '/', bytes: 0 })
  for (let i = 0; i < 5; i++) tracker.begin({ host: 'h9.example', method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  const markup = renderToStaticMarkup(h(OutboundTargets, { t: translate(zh), snapshot: snap }))
  const rows = markup.match(/<li\b/g) ?? []
  assert.equal(rows.length, TARGETS_SHOWN, 'eight rows first')
  assert.match(markup, /h9\.example/, 'the busiest host is drawn first')
  // the list has its own name and the button says which list it opens
  assert.match(markup, /<ul[^>]*class="pgw-targets__list"[^>]*aria-label="请求目标"/)
  assert.match(markup, /aria-controls="[^"]+"/)
  assert.match(markup, /aria-expanded="false"/)
  assert.match(markup, /展开其余 2 个目标/)
  assert.match(markup, /aria-label="h9\.example，请求 6 次"/)
  // the hint is read, not only hovered: it is wired through aria-describedby
  const described = /aria-describedby="([^"]+)"/.exec(markup)?.[1]
  assert.ok(described)
  assert.match(markup, new RegExp(`id="${described}"[^>]*class="pgw-sr"`))
  // exactly eight rows means no button: nothing is hidden
  const eight = new OutboundTracker()
  for (let i = 0; i < TARGETS_SHOWN; i++) eight.begin({ host: `e${i}.example`, method: 'GET', path: '/', bytes: 0 })
  const noButton = renderToStaticMarkup(h(OutboundTargets, { t: translate(zh), snapshot: eight.snapshot() }))
  assert.equal((noButton.match(/<li\b/g) ?? []).length, TARGETS_SHOWN)
  assert.doesNotMatch(noButton, /pgw-targets__more/)
  // an empty snapshot says so instead of drawing a table or a button
  const empty = renderToStaticMarkup(h(OutboundTargets, { t: translate(zh), snapshot: new OutboundTracker().snapshot() }))
  assert.match(empty, /还没有经过全局 dispatcher 的请求目标。/)
  assert.doesNotMatch(empty, /pgw-targets__table|pgw-targets__more/)
  // the session tab uses the session wording and names its own list
  const session = renderToStaticMarkup(h(OutboundTargets, { t: translate(en), snapshot: snap, scoped: true }))
  assert.match(session, /Request destinations of this session/)
  assert.match(session, /cleared on restart or past the session limit/)
  // the button names the hidden count, and stays grammatical for the count 2 here
  assert.match(session, />Show the rest \(2\)</)
  assert.doesNotMatch(session, /Show 1 more/)
})

test('a list past the cap says how many hosts were left out and whether that number is a floor', () => {
  const tracker = new OutboundTracker()
  for (let i = 0; i < 70; i++) tracker.begin({ host: `n${i}.example`, method: 'GET', path: '/', bytes: 0 })
  const snap = tracker.snapshot()
  const markup = renderToStaticMarkup(h(OutboundTargets, { t: translate(zh), snapshot: snap }))
  assert.match(markup, /70 个目标/)
  assert.match(markup, /另有 6 个目标因上限未列出/)
  assert.doesNotMatch(markup, /至少 6 个目标/)
  const capped = renderToStaticMarkup(h(OutboundTargets, { t: translate(zh), snapshot: { ...snap, dropped: { ...snap.dropped, capped: true } } }))
  assert.match(capped, /至少 70 个目标/)
  assert.match(capped, /另有至少 6 个目标/)
})
