import { currentSession } from './providers.ts'

/**
 * What the gateway lets leave this process, counted per destination
 * (docs/adr/0043).
 *
 * Every request that reaches the dispatcher is noted here whether it is masked,
 * masked one-way, handed to the other half, sent on as it came, or refused: the
 * point of the list is to show what the process itself opens, which the records
 * cannot — they only hold requests masking touched. Nothing here blocks
 * anything, and nothing here is written to disk: the list is this process's
 * own, and a restart starts it over.
 *
 * What is kept is a destination, not a conversation: host and port, the method,
 * a path with its identifiers and query string taken out, the number of bytes
 * declared, and how the request was handled. No header, no body, no full URL.
 *
 * A request a session started is counted twice: once for the process and once
 * for that session, so a session's own tab can show what came through it without
 * claiming the traffic of the process around it.
 */

/** How one request was handled: masked here, masked one-way, handed to the stream half, sent as it came, or not sent at all. */
export type OutboundVerdict = 'masked' | 'egress' | 'stream' | 'passed' | 'refused'

/** One destination, as the card shows it. */
export interface OutboundHostRow {
  /** `host:port`, lower case, as the request addressed it. */
  host: string
  /** Requests seen for it in this process. */
  n: number
  /** Bytes those requests declared, summed; 0 where none declared a length. */
  bytes: number
  firstAt: string
  lastAt: string
  /** Requests by method, the first few distinct ones. */
  methods: Record<string, number>
  /** Requests whose method did not fit in `methods`, so the counts still add up to `n`. */
  methodsOther: number
  verdicts: Record<OutboundVerdict, number>
  /** The most-requested paths, with identifiers and query strings taken out. */
  paths: Array<{ method: string; path: string; n: number }>
}

/** One request, newest first: what the card lists under the totals. */
export interface OutboundRecentRow {
  at: string
  host: string
  method: string
  path: string
  verdict: OutboundVerdict
}

/** What the list had no room for, so a short list never reads as "nothing else happened". */
export interface OutboundDropped {
  /**
   * Destinations past `MAX_HOSTS`. At most `MAX_DROPPED` distinct names are
   * counted, and `capped` says whether even those ran out.
   */
  hosts: number
  /** Requests those destinations account for. They are part of `requests`. */
  requests: number
  /** Bytes those requests declared. */
  bytes: number
  /** Whether more distinct destinations existed than `hosts` could name, so the number is a floor. */
  capped: boolean
}

/** The list as one read sees it. */
export interface OutboundSnapshot {
  /** When this list started: its first request, or when it was made if none came. */
  since: string
  /** Requests noted in all: those in `dropped` included, and the ones that were never sent. */
  requests: number
  /** Destinations, most requests first. */
  hosts: OutboundHostRow[]
  /** The latest requests, newest first: a window of ten by design, not a truncation. */
  recent: OutboundRecentRow[]
  dropped: OutboundDropped
}

/** One request as the dispatcher saw it, before its verdict is known. */
export interface OutboundRequest {
  host: string
  method: string
  /** The request target as sent, query string and all: it is reduced here, never kept. */
  path: string
  /** The body length the request declared, 0 when it declared none. */
  bytes: number
}

/** A noted request: the caller says how it went once that is decided. */
export interface OutboundEntry {
  verdict(value: OutboundVerdict): void
}

/** Destinations kept per list: enough for every plugin on one machine, few enough to answer in one reply. */
const MAX_HOSTS = 64
/** Requests kept for the list under the totals: the latest ten, shown as they are, never paged. */
const MAX_RECENT = 10
/** Paths kept per destination: the busiest, the coldest replaced when a new one arrives. */
const MAX_PATHS = 8
/** Methods kept per destination; a method past this many is counted in `methodsOther` instead. */
const MAX_METHODS = 8
/** Sessions given their own list; the most recently used — read or written — are the ones kept. */
const MAX_SESSIONS = 16
/**
 * Destinations past `MAX_HOSTS` whose names are still kept apart, so the card
 * can say how many were left out. Names past this one are still counted in
 * `dropped.requests` and `dropped.bytes`, only no longer counted separately.
 */
const MAX_DROPPED = 1024
/** The longest request target parsed; anything past it cannot change a 96-character path. */
const MAX_TARGET = 1024
/** The longest path the list keeps, an ellipsis included. */
const MAX_PATH = 96
/**
 * The longest destination name kept, and the longest method. A DNS name stops at
 * 253 characters and a method at a word; anything past these is not a name this
 * list can group by, and keeping it whole would let a sender decide how much of
 * the card's memory one row takes (docs/adr/0043).
 */
const MAX_HOST = 253
const MAX_METHOD = 16
/** What a name past those limits is counted as: still a request, never a name of its own. */
const OTHER_HOST = '!other'
const OTHER_METHOD = 'OTHER'

/**
 * A path segment the list keeps as it is: a lower-case word the request path
 * uses (at most 24 characters, letters, `-` and `_`), or a version such as
 * `v1`. Everything else names one thing — an id, a token, a signature — and is
 * replaced, so the same call groups together (docs/adr/0043). The bound is
 * part of the rule: a longer run is not a word, it is a key.
 */
const WORD = /^(?:[a-z][a-z_-]{0,23}|v\d{1,3}[a-z]{0,8})$/

/**
 * Whether one path segment names something rather than being a word the path
 * uses. The test is a whitelist: an unknown shape is an identifier, so a token
 * that lands in a path cannot be kept by being unlike the names thought of
 * (docs/adr/0008).
 */
function isIdentifier(part: string): boolean {
  return part !== '' && !WORD.test(part)
}

/**
 * A path as the list keeps it: no query string, no fragment, identifiers as
 * `:id`, and short. The query is where a caller puts a token or a signature,
 * and this list is not a place to keep one (docs/adr/0008).
 */
export function pathOf(target: string): string {
  // Cut first, parse second: whether the query survives is decided here, not
  // by a parser that a target without a slash never reaches.
  const whole = target.split(/[?#]/)[0] ?? ''
  let cut = whole
  if (whole.length > MAX_TARGET) {
    // A target this long is cut mid-segment, and half a segment is not a name
    // this list can vouch for: everything after the last whole one goes.
    const kept = whole.slice(0, MAX_TARGET)
    const end = kept.lastIndexOf('/')
    cut = end > 0 ? kept.slice(0, end) : ''
  }
  let raw: string
  if (!cut.includes('/')) {
    // a CONNECT names an authority rather than a path, and it is the whole target
    raw = cut
  } else {
    try {
      raw = new URL(cut, 'http://target.invalid').pathname
    } catch {
      raw = cut
    }
  }
  const trimmed = raw.startsWith('/') ? raw : `/${raw}`
  const parts = trimmed.split('/').map((part) => (isIdentifier(part) ? ':id' : part))
  const path = parts.join('/')
  return path.length <= MAX_PATH ? path : `${path.slice(0, MAX_PATH - 1)}…`
}

/** One request reduced to what a list keeps, so the process list and a session list read the same request the same way. */
interface Noted {
  at: string
  host: string
  method: string
  path: string
  bytes: number
}

/**
 * The destinations this process has opened, and how each request was handled.
 * One instance per process, handed to the dispatcher and read by the card.
 */
export class OutboundTracker {
  readonly #all = new Bucket()
  readonly #sessions = new Map<string, Bucket>()
  /** When this list was made, which is what an empty session list names: it has no first request yet. */
  readonly #born = new Date().toISOString()

  /**
   * Notes one request about to be dispatched and hands back the way to say how
   * it went. A request a session started is counted here and in that session's
   * own list, so both read the same wins.
   */
  begin(request: OutboundRequest): OutboundEntry {
    const session = currentSession()
    const host = request.host.toLowerCase()
    const method = request.method.toUpperCase()
    const noted: Noted = {
      at: new Date().toISOString(),
      host: host.length <= MAX_HOST ? host : OTHER_HOST,
      method: method.length <= MAX_METHOD ? method : OTHER_METHOD,
      path: pathOf(request.path),
      bytes: Number.isSafeInteger(request.bytes) && request.bytes > 0 ? request.bytes : 0,
    }
    const entries = [this.#all.begin(noted)]
    if (session !== undefined && session !== '') entries.push(this.#forSession(session).begin(noted))
    return {
      verdict: (value: OutboundVerdict): void => {
        for (const entry of entries) entry.verdict(value)
      },
    }
  }

  /**
   * What the card reads: the process's own list, or one session's when
   * `session` is named. A session with nothing noted yet reads as an empty
   * list, not as the process's, and reading one keeps it for later reads.
   */
  snapshot(session?: string): OutboundSnapshot {
    if (session === undefined || session === '') return this.#all.snapshot()
    const bucket = this.#sessions.get(session)
    if (bucket === undefined) return { since: this.#born, requests: 0, hosts: [], recent: [], dropped: { hosts: 0, requests: 0, bytes: 0, capped: false } }
    // A session read now is the least likely to be dropped next: the tab
    // polls this list, and one being looked at must not be evicted for one
    // that is idle (docs/adr/0043).
    this.#sessions.delete(session)
    this.#sessions.set(session, bucket)
    return bucket.snapshot()
  }

  /** One session's own list, made on first use and kept most-recently-used last so the evicted one is the least read. */
  #forSession(session: string): Bucket {
    const had = this.#sessions.get(session)
    if (had !== undefined) {
      this.#sessions.delete(session)
      this.#sessions.set(session, had)
      return had
    }
    if (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = this.#sessions.keys().next()
      if (!oldest.done) this.#sessions.delete(oldest.value)
    }
    const fresh = new Bucket()
    this.#sessions.set(session, fresh)
    return fresh
  }
}

/** One list: the process's, or one session's. The same caps and the same shape. */
class Bucket {
  readonly #hosts = new Map<string, OutboundHostRow>()
  readonly #dropped = new Set<string>()
  readonly #recent: OutboundRecentRow[] = []
  readonly #born = new Date().toISOString()
  #first: string | undefined
  #requests = 0
  #droppedRequests = 0
  #droppedBytes = 0
  /** Whether distinct destinations past `MAX_DROPPED` stopped being counted, so the number is a floor. */
  #droppedCapped = false

  get since(): string {
    return this.#first ?? this.#born
  }

  begin(noted: Noted): OutboundEntry {
    const { at, host, method, path, bytes } = noted
    this.#first ??= at
    // Counted before the table decides whether it has room: the total answers
    // "how many requests came through", not "how many fitted" (docs/adr/0043).
    this.#requests++
    const row = this.#rowFor(host, bytes, at)
    const recent: OutboundRecentRow = { at, host, method, path, verdict: 'passed' }
    this.#recent.unshift(recent)
    if (this.#recent.length > MAX_RECENT) this.#recent.pop()
    if (row === undefined) {
      // No row to keep the counts in, but the latest requests are still the
      // latest: the window under the totals names every one of them.
      let settled = false
      return {
        verdict: (value: OutboundVerdict): void => {
          if (settled) return
          settled = true
          recent.verdict = value
        },
      }
    }
    this.#countMethod(row, method)
    this.#countPath(row, method, path)
    // a request is noted as sent as it came until the dispatcher says otherwise
    row.verdicts.passed++
    let previous: OutboundVerdict = 'passed'
    let settled = false
    return {
      verdict: (value: OutboundVerdict): void => {
        // one request has one outcome: the first answer is the one it got
        if (settled) return
        settled = true
        row.verdicts[previous] = Math.max(0, row.verdicts[previous] - 1)
        row.verdicts[value]++
        recent.verdict = value
        previous = value
      },
    }
  }

  snapshot(): OutboundSnapshot {
    // A copy: a snapshot is what one read saw, and counting goes on while the
    // card draws it (docs/adr/0043).
    const hosts = [...this.#hosts.values()]
      .map((row) => ({
        ...row,
        methods: { ...row.methods },
        verdicts: { ...row.verdicts },
        // sorted here, not per request: the busiest first is what the card
        // draws, and the counting path is not the place to order eight rows
        paths: row.paths.map((p) => ({ ...p })).sort((a, b) => b.n - a.n),
      }))
      .sort((a, b) => b.n - a.n)
    return {
      since: this.since,
      requests: this.#requests,
      hosts,
      recent: this.#recent.map((row) => ({ ...row })),
      dropped: { hosts: this.#dropped.size, requests: this.#droppedRequests, bytes: this.#droppedBytes, capped: this.#droppedCapped },
    }
  }

  /** The row `host` counts into, or undefined when the table is full: what it then sends still counts in `dropped`. */
  #rowFor(host: string, bytes: number, at: string): OutboundHostRow | undefined {
    const had = this.#hosts.get(host)
    if (had !== undefined) {
      had.n++
      had.bytes += bytes
      had.lastAt = at
      return had
    }
    if (this.#hosts.size >= MAX_HOSTS) {
      if (!this.#dropped.has(host)) {
        if (this.#dropped.size < MAX_DROPPED) this.#dropped.add(host)
        else this.#droppedCapped = true
      }
      this.#droppedRequests++
      this.#droppedBytes += bytes
      return undefined
    }
    const fresh: OutboundHostRow = {
      host,
      n: 1,
      bytes,
      firstAt: at,
      lastAt: at,
      methods: {},
      methodsOther: 0,
      verdicts: { masked: 0, egress: 0, stream: 0, passed: 0, refused: 0 },
      paths: [],
    }
    this.#hosts.set(host, fresh)
    return fresh
  }

  #countMethod(row: OutboundHostRow, method: string): void {
    const had = row.methods[method]
    if (had !== undefined) {
      row.methods[method] = had + 1
      return
    }
    if (Object.keys(row.methods).length >= MAX_METHODS) {
      row.methodsOther++
      return
    }
    row.methods[method] = 1
  }

  #countPath(row: OutboundHostRow, method: string, path: string): void {
    const seen = row.paths.find((p) => p.method === method && p.path === path)
    if (seen !== undefined) {
      seen.n++
      return
    }
    if (row.paths.length < MAX_PATHS) {
      row.paths.push({ method, path, n: 1 })
      return
    }
    // The newest path takes the coldest place, so a path that turns busy is
    // not frozen out by the first eight seen (docs/adr/0043).
    let coldest = 0
    for (let i = 1; i < row.paths.length; i++) {
      if ((row.paths[i] as { n: number }).n < (row.paths[coldest] as { n: number }).n) coldest = i
    }
    row.paths[coldest] = { method, path, n: 1 }
  }
}
