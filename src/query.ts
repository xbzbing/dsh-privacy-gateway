/**
 * The history query behind the card (docs/adr/0039): the latest records in
 * memory answer the card's own list, but a count on the card covers every day
 * on disk, and the record it came from may be far past the memory's reach. A
 * query therefore reads the day files, a slice at a time, and answers from a
 * frozen snapshot.
 *
 * Three rules shape the code:
 *
 * - A scan that runs out of its time slice keeps its place and can be resumed;
 *   it never starts over, or an early record on a slow disk is unreachable.
 * - A published snapshot never changes. A resumed scan produces a new one, so
 *   a page cursor keeps meaning what it meant when it was handed out.
 * - The model's own text is never a key, a label or a locator. Rows are found
 *   by file and line, and a row is only shown after its line is read again and
 *   its fingerprint matches, so a rewritten file cannot hand out another row.
 */
import { createHash, randomUUID } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'

import { dayOf, decodeRecord, type LoadedRecord, type MaskRecord } from './records.ts'

/** What the query narrows by. */
export type QueryEvent = 'all' | 'anomalies' | 'unmapped' | 'exfil' | 'failed'

/** The first half of a query: what to look for. */
export interface QueryStart {
  mode: 'start'
  /** The local day the range starts, `YYYY-MM-DD`, and the day after it ends. */
  from: string
  to: string
  event: QueryEvent
  /** One session, by the id the record kept; absent means every session. */
  session?: string
  limit?: number
}

/**
 * How one page names where it starts (docs/adr/0039): the cursor this host
 * handed out, which keeps a client that has only cursors working, or the
 * snapshot and the row a reader jumped to, which reaches any page in one
 * answer because the snapshot already holds every ordered row.
 */
export interface QueryPageRef {
  mode: 'page'
  cursor?: string
  snapshotId?: string
  index?: number
  /** Rows in this page, 1–MAX_LIMIT; absent keeps the size the snapshot was published with. */
  limit?: number
}

/** The rest: a build to read, to go on with, to publish, to drop, or a page of one. */
export type QueryMode = QueryStart | { mode: 'poll' | 'resume' | 'partial' | 'cancel'; queryId: string } | QueryPageRef

/** One matched request, as the list shows it. */
export interface QuerySummary {
  /** Where the row sits, and in which query, for the detail call; never a session id. */
  ref: string
  /** The record's own key, when it has one; a legacy row may not. */
  key?: number
  time: string
  turn?: number
  step?: number
  model?: string
  host: string
  from: string
  /** The half that masked it (docs/adr/0040). */
  layer?: 'dispatcher' | 'stream'
  n: number
  restored: number
  unmapped: number
  exfil: number
  failed: boolean
  /** Whether this request kept anonymous notes on its unknown placeholders. */
  evidence: 'none' | 'kept' | 'unknown'
}

/** How much of the range the answer covers (docs/adr/0039). */
export interface QueryCoverage {
  storage: 'disk' | 'mixed' | 'memory-only'
  scan: 'building' | 'paused' | 'ready' | 'partial'
  /** Why the answer is not the whole range; names from a fixed set. */
  reasons: string[]
  /** Whether the reply path is on for this run; a setting, not proof it ran. */
  detection: 'on' | 'off' | 'unknown'
}

/** One page of a snapshot, with the counts of the rows it covers. */
export interface QueryPage {
  snapshotId: string
  items: QuerySummary[]
  nextCursor?: string
  matchedRequests: number
  unmappedOccurrences: number
  riskMatches: number
  coverage: QueryCoverage
  capturedAt: string
  expiresAt: string
  timeZone: string
}

/** What the host answers a mode with. */
export type QueryReply =
  | { status: 'building'; queryId: string; scanned: number; total?: number; retryMs: number }
  | { status: 'paused'; queryId: string; scanned: number; total?: number; canResume: boolean; reason: string }
  | { status: 'ready' | 'partial'; page: QueryPage; queryId?: string }
  | { status: 'error'; code: QueryErrorCode; message: string }

export type QueryErrorCode =
  | 'INVALID_QUERY'
  | 'CURSOR_EXPIRED'
  | 'SNAPSHOT_INVALIDATED'
  | 'RECORD_UNAVAILABLE'
  | 'RESOURCE_LIMIT'
  | 'READ_FAILED'
  | 'UNSUPPORTED_CAPABILITY'

/** What the engine reads and writes; the store owns the files. */
export interface QueryStore {
  /** Settles once the days on disk are in the store, so a query does not count a row twice. */
  loaded?: Promise<void>
  /** Every row the memory holds, read back from disk at mount or added this run. */
  memoryRecords(): readonly MaskRecord[]
  liveRecords(): readonly MaskRecord[]
  loadedLocations(): ReadonlySet<string>
  droppedCounts(): ReadonlyMap<string, number>
  dayFiles(): Promise<string[]>
  dayPath(day: string): string | undefined
}

export interface QueryOptions {
  store: QueryStore
  /** How long one slice may run before it yields; the rest is the next slice. */
  sliceMs?: number
  /** The most rows one scan keeps, as summaries; past it the scan stops and says so. */
  maxCandidates?: number
  /** The most keys one scan remembers, to know which row won. */
  maxKeys?: number
  /** How long a build or a snapshot stays, in ms. */
  ttlMs?: number
  /** How many builds and snapshots one host keeps at once. */
  maxLive?: number
  /** Whether the reply path is on for this run (config restoreLog). */
  detectionOn?: () => boolean
  /**
   * The audit projection of one string (docs/adr/0008): the list a page shows
   * is read again under the rules in force now, so a value learned after the row
   * was written is still hidden. Applied to the page's own rows, never to the
   * candidate the scan keeps, which is not shown.
   *
   * Required on purpose: an optional projection whose absence means "pass the
   * text through" is one more caller away from showing a value the record was
   * written to hide.
   */
  project: (text: string) => string | undefined
  /** The clock, for the tests. */
  now?: () => Date
  /** The zone the page names, as the host's own name for it. */
  timeZone?: string
}

/** Where one row sits: a day file and the line's first byte. */
interface Place {
  day: string
  offset: number
  /** The line's fingerprint, so a rewritten file cannot answer for another row. */
  print: string
  /** The row itself, for one the memory holds: it answers rather than the line. */
  row?: LoadedRecord
}

interface Candidate extends Place {
  ref: string
  /**
   * What the page shows. A scan of a busy month keeps tens of thousands of
   * these, so it keeps the summary rather than the record with its values and
   * their context; the record is read again when a row is opened (docs/adr/0039).
   */
  summary: QuerySummary
  /** The row itself, only for one the memory holds (loaded from disk or added this run). */
  memory?: LoadedRecord
}

interface Build {
  id: string
  req: QueryStart
  files: string[]
  /** The file being read, and where in it. */
  index: number
  offset: number
  /** The byte the unread tail starts at, and the tail itself. */
  base: number
  /** The unfinished raw line carried to the next read without decoding partial UTF-8. */
  pending: Buffer
  /** A dropped build must not resume work after an outstanding filesystem operation. */
  cancelled: boolean
  /** One scan owns the offsets; simultaneous resumes share its result. */
  flight?: Promise<QueryReply>
  /** Idle builds expire without keeping a file open between slices. */
  expiresAt: number
  /** Keys already met, newest first, so the first row read is the winner. */
  seen: Set<number>
  rows: Candidate[]
  /** Why the scan stopped short, if it did. */
  stopped?: string
  /** Whether the last slice ended on its budget rather than on the file. */
  paused: boolean
  /** The page already published for this build, when one was asked for. */
  page?: QueryPage
  done: boolean
  /** The file's identity when it was first read, to notice a swap. */
  stamps: Map<string, string>
}

interface Snapshot {
  id: string
  /** The page size the query asked for; a cursor keeps it. */
  limit: number
  rows: QuerySummary[]
  places: Map<string, Place>
  matched: number
  unmapped: number
  risk: number
  coverage: QueryCoverage
  capturedAt: string
  expiresAt: string
}

/** The default caps; every one of them is a proposal to measure (docs/adr/0039). */
const DEFAULT_SLICE_MS = 10_000
const DEFAULT_MAX_CANDIDATES = 100_000
const DEFAULT_MAX_KEYS = 100_000
const DEFAULT_TTL_MS = 5 * 60_000
const DEFAULT_MAX_LIVE = 4
const READ_CHUNK = 1 << 20
/** The fewest lines a slice reads before it looks at its budget. */
const MIN_LINES = 200
/** The page size a query gets when it asks for none: the records list's default. */
const DEFAULT_LIMIT = 20
export const MAX_LIMIT = 200

/** The line's fingerprint: enough to tell one row from another, not the row. */
function printOf(line: string): string {
  return createHash('sha256').update(line).digest('hex').slice(0, 16)
}

/**
 * The ref the next row of this build gets: the build it came from and its place
 * in it. A ref names one row for as long as the host holds the snapshots it
 * belongs to, so a page kept from one query cannot be opened as the row of
 * another that happens to sit at the same place (docs/adr/0039).
 */
function nextRef(build: Build): string {
  return `${build.id}:r${build.rows.length}`
}

/** An option the caller gave, or the default when it is not a usable number; a count of nothing is one. */
function atLeastOne(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback
}

/** The events a query narrows by. */
const EVENTS = new Set(['all', 'anomalies', 'unmapped', 'exfil', 'failed'])

function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** The label a row shows for where it came from. */
function fromOf(row: { workspace?: string; title?: string; session?: string }): string {
  return [row.workspace, row.title ?? row.session].filter((x): x is string => typeof x === 'string' && x !== '').join(' · ')
}

function summaryOf(row: LoadedRecord, ref: string): QuerySummary {
  return {
    ref,
    ...(row.key !== undefined ? { key: row.key } : {}),
    time: row.time,
    ...(row.turn !== undefined && row.step !== undefined ? { turn: row.turn, step: row.step } : {}),
    ...(row.model !== undefined ? { model: row.model } : {}),
    host: row.host,
    from: fromOf(row),
    ...(row.layer !== undefined ? { layer: row.layer } : {}),
    n: row.n,
    restored: row.restored,
    unmapped: row.unmapped,
    exfil: row.exfil ?? 0,
    failed: row.failed === true,
    evidence: row.unknown !== undefined && row.unknown.length > 0 ? 'kept' : row.unmapped > 0 ? 'unknown' : 'none',
  }
}

/** Whether a row is one the query is looking for. */
function matches(row: LoadedRecord, event: QueryEvent): boolean {
  if (event === 'all') return true
  if (event === 'anomalies') return row.unmapped > 0 || (row.exfil ?? 0) > 0 || row.failed === true
  if (event === 'unmapped') return row.unmapped > 0
  if (event === 'exfil') return (row.exfil ?? 0) > 0
  return row.failed === true
}

/**
 * Reads one day file's lines with the byte each starts at, a chunk at a time,
 * so a big day costs one buffer and not the whole file. The last line of a
 * file a crash cut short is read as a line and then rejected by the decoder.
 */
async function* lines(file: string, from: number, active: () => boolean): AsyncGenerator<{ offset: number; line: string }> {
  const handle = await open(file, 'r')
  try {
    if (!active()) return
    const buffer = Buffer.allocUnsafe(READ_CHUNK)
    let position = from
    let pending = Buffer.alloc(0)
    for (;;) {
      if (!active()) return
      const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK, position)
      if (!active()) return
      if (bytesRead === 0) break
      position += bytesRead
      const data = Buffer.concat([pending, buffer.subarray(0, bytesRead)])
      const dataStart = position - data.length
      let cursor = 0
      for (;;) {
        const cut = data.indexOf(0x0a, cursor)
        if (cut < 0) break
        yield { offset: dataStart + cursor, line: data.toString('utf8', cursor, cut) }
        cursor = cut + 1
      }
      pending = Buffer.from(data.subarray(cursor))
    }
    if (pending.length > 0) yield { offset: position - pending.length, line: pending.toString('utf8') }
  } finally {
    await handle.close()
  }
}

/**
 * The history queries of one host (docs/adr/0039). A build is resumable and a
 * snapshot is frozen; the two are separate objects on purpose, so a page
 * cursor keeps its meaning while a scan goes on.
 */
export class QueryEngine {
  readonly #o: Required<Omit<QueryOptions, 'detectionOn'>> & Pick<QueryOptions, 'detectionOn'>
  readonly #builds = new Map<string, Build>()
  readonly #snapshots = new Map<string, Snapshot>()
  /**
   * Names this host's queries. A page kept from before a remount or a restart
   * must not name a row of the new host by accident, so no two hosts share a
   * query number (docs/adr/0039).
   */
  readonly #tag = randomUUID().replace(/-/g, '').slice(0, 6)
  #seq = 0
  #snapSeq = 0
  #disposed = false
  #disposing?: Promise<void>
  #epoch = 0
  readonly #pending = new Set<Promise<unknown>>()

  constructor(options: QueryOptions) {
    this.#o = {
      store: options.store,
      sliceMs: options.sliceMs ?? DEFAULT_SLICE_MS,
      maxCandidates: options.maxCandidates ?? DEFAULT_MAX_CANDIDATES,
      maxKeys: options.maxKeys ?? DEFAULT_MAX_KEYS,
      // a host that holds nothing cannot answer a page it has just published
      ttlMs: atLeastOne(options.ttlMs, DEFAULT_TTL_MS),
      maxLive: atLeastOne(options.maxLive, DEFAULT_MAX_LIVE),
      detectionOn: options.detectionOn,
      project: options.project,
      now: options.now ?? (() => new Date()),
      timeZone: options.timeZone ?? 'Asia/Shanghai',
    }
  }

  /** The mode the caller asked for, answered from a build or a snapshot. */
  run(mode: QueryMode): Promise<QueryReply> {
    return this.#track(async () => {
      const reply = await this.#run(mode)
      // A slice can be revoked while its finally is still closing the file.
      if (this.#disposed || ((reply.status === 'paused' || reply.status === 'building') && !this.#builds.has(reply.queryId))) return this.#expired()
      return reply
    })
  }

  async #run(mode: QueryMode): Promise<QueryReply> {
    if (this.#disposed) return this.#expired()
    this.#expire()
    if (mode.mode === 'start') return this.#start(mode)
    if (mode.mode === 'page') return this.#page(mode)
    const build = this.#builds.get(mode.queryId)
    if (!build) return this.#expired()
    build.expiresAt = this.#o.now().getTime() + this.#o.ttlMs
    if (mode.mode === 'poll') return this.#state(build)
    if (mode.mode === 'cancel') {
      this.#drop(build.id)
      await build.flight
      return { status: 'error', code: 'UNSUPPORTED_CAPABILITY', message: 'cancelled' }
    }
    if (mode.mode === 'partial') return this.#publish(build, true)
    return this.#resume(build)
  }

  /** Stops admission immediately and waits for outstanding scans and their file cleanup. */
  dispose(): Promise<void> {
    if (this.#disposing) return this.#disposing
    this.#disposed = true
    for (const id of [...this.#builds.keys()]) this.#drop(id)
    this.#disposing = Promise.allSettled([...this.#pending]).then(() => { this.#snapshots.clear() })
    return this.#disposing
  }

  /** History was cleared: revoke builds and snapshots, and wait for their file work to unwind. */
  reset(): Promise<void> {
    this.#epoch++
    for (const id of [...this.#builds.keys()]) this.#drop(id)
    this.#snapshots.clear()
    return Promise.allSettled([...this.#pending]).then(() => {})
  }

  /** Tracks work while it waits for the store or filesystem, so disposal can drain it. */
  #track<T>(work: () => Promise<T>): Promise<T> {
    const pending = work()
    this.#pending.add(pending)
    return pending.finally(() => { this.#pending.delete(pending) })
  }

  #expired(): QueryReply {
    return { status: 'error', code: 'CURSOR_EXPIRED', message: 'this query is no longer held' }
  }

  #owns(build: Build): boolean {
    return !this.#disposed && !build.cancelled && this.#builds.get(build.id) === build
  }

  /** Revokes ownership; an outstanding scan closes its own local handle in finally. */
  #drop(id: string): void {
    const build = this.#builds.get(id)
    if (build === undefined) return
    build.cancelled = true
    this.#builds.delete(id)
  }

  #state(build: Build): QueryReply {
    if (!this.#owns(build)) return this.#expired()
    if (build.done) return this.#publish(build, false)
    if (build.stopped !== undefined && build.page) return this.#repage(build.page, build.req.limit ?? DEFAULT_LIMIT, build.id)
    if (build.stopped !== undefined) {
      return { status: 'paused', queryId: build.id, scanned: build.index, total: build.files.length, canResume: false, reason: build.stopped }
    }
    // a slice that ended on its budget waits for the reader; one still going
    // asks again on its own
    if (build.paused) {
      return { status: 'paused', queryId: build.id, scanned: build.index, total: build.files.length, canResume: true, reason: 'slice' }
    }
    return { status: 'building', queryId: build.id, scanned: build.index, total: build.files.length, retryMs: 200 }
  }

  async #start(req: QueryStart): Promise<QueryReply> {
    const epoch = this.#epoch
    const limit = req.limit ?? DEFAULT_LIMIT
    if (!isDay(req.from) || !isDay(req.to) || req.from > req.to || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return { status: 'error', code: 'INVALID_QUERY', message: 'a day range and a limit of 1 to 200 are needed' }
    }
    if (!EVENTS.has(req.event)) {
      return { status: 'error', code: 'INVALID_QUERY', message: 'an event to narrow by is needed' }
    }
    if (req.session !== undefined && (typeof req.session !== 'string' || req.session === '')) {
      return { status: 'error', code: 'INVALID_QUERY', message: 'a session id is needed' }
    }
    // the store's own read of the day files comes first: a row it kept in
    // memory is counted there, and the query must not count it again
    if (this.#o.store.loaded) await this.#o.store.loaded
    if (this.#disposed || this.#epoch !== epoch) return this.#expired()
    this.#trim()
    const files = (await this.#o.store.dayFiles()).filter((d) => d >= req.from && d < req.to)
    if (this.#disposed || this.#epoch !== epoch) return this.#expired()
    const id = `q${this.#tag}-${++this.#seq}`
    const build: Build = {
      id,
      req: { ...req, limit },
      files,
      index: 0,
      offset: 0,
      base: 0,
      pending: Buffer.alloc(0),
      seen: new Set(),
      rows: [],
      done: files.length === 0,
      paused: false,
      stamps: new Map(),
      cancelled: false,
      expiresAt: this.#o.now().getTime() + this.#o.ttlMs,
    }
    // A row the memory holds wins over its line on disk, as the load does, and
    // is a candidate itself: the line below skips what the memory answers for.
    // The memory also holds rows read back at mount, which no other pass counts.
    for (const row of this.#o.store.memoryRecords()) {
      const day = dayOf(new Date(row.time))
      if (day < req.from || day >= req.to) continue
      if (row.key !== undefined) build.seen.add(row.key)
      if (req.session !== undefined && row.session !== req.session) continue
      if (!matches(row, req.event)) continue
      const ref = nextRef(build)
      build.rows.push({ day, offset: -1, print: '', ref, summary: summaryOf(row, ref), memory: row })
    }
    this.#builds.set(id, build)
    if (build.rows.length > this.#o.maxCandidates) {
      build.rows.length = this.#o.maxCandidates
      build.stopped = 'too-many-matches'
      return this.#state(build)
    }
    return this.#scan(build)
  }

  /** Concurrent resumes cannot race the same offsets or open a second file. */
  #scan(build: Build): Promise<QueryReply> {
    if (build.flight) return build.flight
    build.paused = false
    const flight = this.#pump(build).finally(() => {
      if (build.flight === flight) build.flight = undefined
      if (this.#owns(build)) build.expiresAt = this.#o.now().getTime() + this.#o.ttlMs
    })
    build.flight = flight
    return flight
  }

  /**
   * One slice owns its file until finally. Offsets and the unread tail survive
   * a pause, but an idle query owns no descriptor. Reopening validates the file
   * identity so a replacement cannot join content from two files (docs/adr/0039).
   */
  async #pump(build: Build): Promise<QueryReply> {
    const until = this.#o.now().getTime() + this.#o.sliceMs
    let handle: FileHandle | undefined
    try {
      while (!build.done) {
        if (!this.#owns(build)) return this.#expired()
        const day = build.files[build.index] as string
        const path = this.#o.store.dayPath(day)
        if (path === undefined) {
          build.stopped = 'unreadable'
          return this.#state(build)
        }
        if (!handle) {
          try {
            handle = await open(path, 'r')
            if (!this.#owns(build)) return this.#expired()
            const stat = await handle.stat()
            if (!this.#owns(build)) return this.#expired()
            const stamp = `${stat.dev}:${stat.ino}`
            const previous = build.stamps.get(day)
            if ((previous !== undefined && previous !== stamp) || stat.size < build.offset) {
              build.stopped = 'unreadable'
              return this.#state(build)
            }
            build.stamps.set(day, stamp)
          } catch {
            build.stopped = 'unreadable'
            return this.#state(build)
          }
        }
        // Complete lines already read last slice are processed only after the
        // reopened file passed its identity and length checks.
        if (build.pending.length > 0) {
          const data = build.pending
          let cursor = 0
          let lines = 0
          for (;;) {
            const cut = data.indexOf(0x0a, cursor)
            if (cut < 0) break
            const at = build.base
            const line = data.toString('utf8', cursor, cut)
            build.base += cut - cursor + 1
            cursor = cut + 1
            this.#take(build, day, line, at)
            if (build.stopped !== undefined) return this.#state(build)
            if (++lines >= MIN_LINES && this.#o.now().getTime() >= until) {
              build.pending = Buffer.from(data.subarray(cursor))
              build.paused = true
              return this.#state(build)
            }
          }
          build.pending = Buffer.from(data.subarray(cursor))
        }
        const buffer = Buffer.allocUnsafe(READ_CHUNK)
        let bytesRead: number
        try {
          const read = await handle.read(buffer, 0, READ_CHUNK, build.offset)
          if (!this.#owns(build)) return this.#expired()
          bytesRead = read.bytesRead
        } catch {
          build.stopped = 'unreadable'
          return this.#state(build)
        }
        if (bytesRead === 0) {
          await handle.close()
          handle = undefined
          if (!this.#owns(build)) return this.#expired()
          build.pending = Buffer.alloc(0)
          build.index++
          build.offset = 0
          build.base = 0
          if (build.index >= build.files.length) build.done = true
          continue
        }
        build.offset += bytesRead
        build.pending = Buffer.concat([build.pending, buffer.subarray(0, bytesRead)])
        if (this.#o.now().getTime() >= until) {
          build.paused = true
          return this.#state(build)
        }
      }
      return this.#publish(build, false)
    } finally {
      await handle?.close()
    }
  }

  /** One line: the winner of its key, and a candidate when it is what was asked for. */
  #take(build: Build, day: string, line: string, offset: number): void {
    const row = decodeRecord(line)
    if (!row) return
    const at = `${day}#${offset}`
    // A row this store already read into memory is counted there, not twice here.
    if (this.#o.store.loadedLocations().has(at)) return
    if (row.key !== undefined) {
      if (build.seen.has(row.key)) return
      if (build.seen.size >= this.#o.maxKeys) {
        build.stopped = 'key-space'
        return
      }
      build.seen.add(row.key)
    }
    if (build.req.session !== undefined && row.session !== build.req.session) return
    if (!matches(row, build.req.event)) return
    const ref = nextRef(build)
    build.rows.push({ day, offset, print: printOf(line), ref, summary: summaryOf(row, ref) })
    if (build.rows.length > this.#o.maxCandidates) {
      build.rows.pop()
      build.stopped = 'too-many-matches'
    }
  }

  /** A slice is over: either the build goes on from here, or it is published. */
  async #resume(build: Build): Promise<QueryReply> {
    if (build.done) return this.#publish(build, false)
    if (build.stopped !== undefined && build.page) return this.#repage(build.page, build.req.limit ?? DEFAULT_LIMIT, build.id)
    if (build.stopped !== undefined) {
      return { status: 'paused', queryId: build.id, scanned: build.index, total: build.files.length, canResume: false, reason: build.stopped }
    }
    return this.#scan(build)
  }

  /** The rows in the order the page shows them: by key, then the old rows with none. */
  #ordered(build: Build): Candidate[] {
    const keyed = build.rows.filter((r) => r.summary.key !== undefined).sort((a, b) => (b.summary.key as number) - (a.summary.key as number))
    const keyless = build.rows.filter((r) => r.summary.key === undefined).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.offset - b.offset))
    return [...keyed, ...keyless]
  }

  #publish(build: Build, partial: boolean): QueryReply {
    if (!this.#owns(build)) return this.#expired()
    // a page asked for twice is the same page: a build goes on, a snapshot does not
    if (partial && build.page) return this.#repage(build.page, build.req.limit ?? DEFAULT_LIMIT, build.id)
    const rows = this.#ordered(build)
    const places = new Map<string, Place>()
    for (const row of rows) places.set(row.ref, { day: row.day, offset: row.offset, print: row.print, ...(row.memory ? { row: row.memory } : {}) })
    const reasons: string[] = []
    if (partial || build.stopped !== undefined) reasons.push(build.stopped ?? 'partial')
    const dropped = [...this.#o.store.droppedCounts()].filter(([day]) => day >= (build.req.from as string) && day < (build.req.to as string))
    if (dropped.length > 0) reasons.push('write-gaps')
    const storage: QueryCoverage['storage'] = build.files.length === 0 ? 'memory-only' : this.#o.store.liveRecords().length > 0 ? 'mixed' : 'disk'
    const capturedAt = this.#o.now().toISOString()
    // each publish is its own snapshot: a resumed scan must not change a page
    const id = `s${build.id}-${++this.#snapSeq}`
    const page: QueryPage = {
      snapshotId: id,
      items: rows.map((r) => r.summary),
      // The three numbers describe the rows this snapshot holds, so they are
      // read off those rows: an accumulator kept beside them drifts the moment a
      // row is dropped (the candidate cap does exactly that), and a count that
      // disagrees with the list it describes is worse than no count.
      matchedRequests: rows.length,
      unmappedOccurrences: rows.reduce((n, r) => n + (r.summary.unmapped ?? 0), 0),
      riskMatches: rows.reduce((n, r) => n + ((r.summary.exfil ?? 0) > 0 ? 1 : 0), 0),
      coverage: {
        storage,
        scan: reasons.length === 0 ? 'ready' : 'partial',
        reasons,
        detection: this.#o.detectionOn === undefined ? 'unknown' : this.#o.detectionOn() ? 'on' : 'off',
      },
      capturedAt,
      expiresAt: new Date(this.#o.now().getTime() + this.#o.ttlMs).toISOString(),
      timeZone: this.#o.timeZone,
    }
    this.#snapshots.set(id, {
      id,
      limit: build.req.limit ?? DEFAULT_LIMIT,
      rows: page.items,
      places,
      matched: page.matchedRequests,
      unmapped: page.unmappedOccurrences,
      risk: page.riskMatches,
      coverage: page.coverage,
      capturedAt,
      expiresAt: page.expiresAt,
    })
    if (partial) build.page = this.#cut(id, page, build.req.limit ?? DEFAULT_LIMIT)
    else this.#drop(build.id)
    this.#trim()
    // The first page comes with the answer; the rest is asked for by cursor.
    return { status: page.coverage.scan === 'ready' ? 'ready' : 'partial', page: this.#cut(id, page, build.req.limit ?? DEFAULT_LIMIT), ...(partial ? { queryId: build.id } : {}) }
  }

  /**
   * A page this build already published, read again: the rows come from its
   * snapshot and the projection runs now, because a value learned since the
   * page was published must not ride out in a cached copy.
   */
  #repage(page: QueryPage, limit: number, queryId: string): QueryReply & { status: 'partial' } {
    return { status: 'partial', page: this.#cut(page.snapshotId, page, limit), queryId }
  }

  /** The page a snapshot answers with, from where the last one stopped. */
  #cut(id: string, page: QueryPage, limit: number): QueryPage {
    // a snapshot the cap has already dropped still answers with the rows the
    // build held, cut to the size asked for rather than handed out whole
    const rows = this.#snapshots.get(id)?.rows ?? page.items
    const items = this.#shown(rows.slice(0, limit))
    return {
      ...page,
      items,
      ...(rows.length > items.length ? { nextCursor: this.#cursor(id, items.length) } : {}),
    }
  }

  /**
   * The rows of one page as the card may show them (docs/adr/0008): the model,
   * host and origin a row kept are projected again under the rules in force
   * now, so a value learned after the row was written is still hidden. A
   * projection that fails leaves a field it must have empty rather than raw.
   */
  #shown(rows: readonly QuerySummary[]): QuerySummary[] {
    const project = this.#o.project
    return rows.map((row) => ({
      ...row,
      ...(row.model !== undefined ? { model: project(row.model) ?? '' } : {}),
      host: project(row.host) ?? '',
      from: project(row.from) ?? '',
    }))
  }

  #cursor(id: string, index: number): string {
    return Buffer.from(JSON.stringify({ s: id, i: index }), 'utf8').toString('base64url')
  }

  /**
   * One page of a snapshot: a cursor says where it starts, or the reader names
   * the snapshot and the row they jumped to. Both are a slice of the rows the
   * snapshot froze, so any page costs one look-up and no scan (docs/adr/0039).
   */
  #page(mode: Extract<QueryMode, { mode: 'page' }>): QueryReply {
    const byCursor = typeof mode.cursor === 'string' && mode.cursor !== ''
    const byRow = typeof mode.snapshotId === 'string' && mode.snapshotId !== '' && typeof mode.index === 'number'
    if (byCursor === byRow) return { status: 'error', code: 'INVALID_QUERY', message: 'one page cursor, or one snapshot and row index, is needed' }
    if (mode.limit !== undefined && (!Number.isSafeInteger(mode.limit) || mode.limit < 1 || mode.limit > MAX_LIMIT)) {
      return { status: 'error', code: 'INVALID_QUERY', message: `a page holds 1 to ${MAX_LIMIT} rows` }
    }
    let id: string
    let index: number
    if (byCursor) {
      const read = this.#readCursor(mode.cursor as string)
      if (read === undefined) return { status: 'error', code: 'CURSOR_EXPIRED', message: 'this page is no longer held' }
      id = read.id
      index = read.index
    } else {
      id = mode.snapshotId as string
      index = mode.index as number
    }
    if (!Number.isSafeInteger(index) || index < 0) return { status: 'error', code: 'INVALID_QUERY', message: 'a row index is a whole number from 0' }
    const snap = this.#snapshots.get(id)
    if (!snap || index > snap.rows.length) return { status: 'error', code: 'CURSOR_EXPIRED', message: 'this page is no longer held' }
    // A reader paging is a reader at work: the snapshot lives while they read,
    // or a page they have not opened yet would expire under them (docs/adr/0039).
    snap.expiresAt = new Date(this.#o.now().getTime() + this.#o.ttlMs).toISOString()
    const limit = mode.limit ?? snap.limit
    const items = this.#shown(snap.rows.slice(index, index + limit))
    const page: QueryPage = {
      snapshotId: snap.id,
      items,
      matchedRequests: snap.matched,
      unmappedOccurrences: snap.unmapped,
      riskMatches: snap.risk,
      coverage: snap.coverage,
      capturedAt: snap.capturedAt,
      expiresAt: snap.expiresAt,
      timeZone: this.#o.timeZone,
      ...(index + items.length < snap.rows.length ? { nextCursor: this.#cursor(snap.id, index + items.length) } : {}),
    }
    return { status: snap.coverage.scan === 'ready' ? 'ready' : 'partial', page }
  }

  /** The snapshot and row a cursor names, or undefined when it is not one this host reads. */
  #readCursor(cursor: string): { id: string; index: number } | undefined {
    let read: { s?: unknown; i?: unknown }
    try {
      read = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as typeof read
    } catch {
      return undefined
    }
    return typeof read.s === 'string' && typeof read.i === 'number' && Number.isSafeInteger(read.i) && read.i >= 0 ? { id: read.s, index: read.i } : undefined
  }

  /**
   * The row a ref names, read again from its file and only if the line is the
   * one the snapshot was built from. A rewritten or truncated file answers
   * RECORD_UNAVAILABLE rather than another row (docs/adr/0039). The ref names
   * its own build (`nextRef`), so no other query's snapshot can answer for it.
   */
  detail(ref: string): Promise<{ row: LoadedRecord; key?: number } | { code: QueryErrorCode; message: string }> {
    const epoch = this.#epoch
    return this.#track(async () => {
      const found = await this.#detail(ref, epoch)
      // Iterator cleanup is awaited before this last admission check.
      return this.#disposed || this.#epoch !== epoch ? { code: 'RECORD_UNAVAILABLE', message: 'this query is no longer held' } : found
    })
  }

  async #detail(ref: string, epoch: number): Promise<{ row: LoadedRecord; key?: number } | { code: QueryErrorCode; message: string }> {
    const active = (): boolean => !this.#disposed && this.#epoch === epoch
    if (!active()) return { code: 'RECORD_UNAVAILABLE', message: 'this query is no longer held' }
    for (const snap of this.#snapshots.values()) {
      const place = snap.places.get(ref)
      if (!place) continue
      // a row the memory holds answers from it rather than from a line that may have moved
      if (place.row) return { row: place.row, ...(place.row.key !== undefined ? { key: place.row.key } : {}) }
      const path = this.#o.store.dayPath(place.day)
      if (path === undefined) return { code: 'RECORD_UNAVAILABLE', message: 'this record is no longer on disk' }
      try {
        for await (const line of lines(path, place.offset, active)) {
          if (!active()) return { code: 'RECORD_UNAVAILABLE', message: 'this query is no longer held' }
          if (line.offset !== place.offset) return { code: 'RECORD_UNAVAILABLE', message: 'this record has moved' }
          if (printOf(line.line) !== place.print) return { code: 'SNAPSHOT_INVALIDATED', message: 'this record has changed' }
          const row = decodeRecord(line.line)
          if (!row) return { code: 'RECORD_UNAVAILABLE', message: 'this record cannot be read' }
          return { row, ...(row.key !== undefined ? { key: row.key } : {}) }
        }
        return { code: 'RECORD_UNAVAILABLE', message: active() ? 'this record is no longer on disk' : 'this query is no longer held' }
      } catch {
        return { code: 'READ_FAILED', message: 'this record could not be read' }
      }
    }
    return { code: 'RECORD_UNAVAILABLE', message: 'this record is no longer held' }
  }

  /** Drops what is past its time or over the cap: the oldest idle build first, then the snapshot read least recently. */
  #trim(): void {
    const cutoff = this.#o.now().getTime() - this.#o.ttlMs
    for (const [id, snap] of this.#snapshots) if (Date.parse(snap.expiresAt) < cutoff || Date.parse(snap.expiresAt) <= this.#o.now().getTime()) this.#snapshots.delete(id)
    // A build that waits to be resumed goes first; only when none is left does
    // a snapshot go, or a reader who keeps querying would pile one snapshot
    // after another. The one to go is the one whose expiry comes first: a page
    // read renews its snapshot, so the reader's own list outlives the ones
    // nobody is looking at (docs/adr/0039).
    while (this.#builds.size + this.#snapshots.size > this.#o.maxLive) {
      const oldestBuild = this.#builds.keys().next()
      if (!oldestBuild.done) {
        this.#drop(oldestBuild.value)
        continue
      }
      let leastRead: Snapshot | undefined
      for (const snap of this.#snapshots.values()) if (leastRead === undefined || snap.expiresAt < leastRead.expiresAt) leastRead = snap
      if (leastRead === undefined) break
      this.#snapshots.delete(leastRead.id)
    }
  }

  #expire(): void {
    const now = this.#o.now().getTime()
    for (const [id, snap] of this.#snapshots) if (Date.parse(snap.expiresAt) <= now) this.#snapshots.delete(id)
    for (const [id, build] of this.#builds) if (build.done || (!build.flight && build.expiresAt <= now)) this.#drop(id)
  }
}
