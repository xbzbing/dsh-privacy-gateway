import { createRequire } from 'node:module'

import type { Context } from '@deepseek-ai/cordis'

import type { MaskRecord, Stats } from './records.ts'
import type { OutboundSnapshot } from './outbound.ts'
import { MAX_LIMIT, type QueryEvent, type QueryMode, type QueryReply } from './query.ts'

/**
 * The two pieces this plugin uses from `@deepseek-ai/dsh-typert-protocol`,
 * typed here rather than imported so the module loads on a host that does not
 * offer the package at all.
 */
export interface TypertProtocol {
  /** Marks one method as Remote; `markRemote` applies it by hand (no decorator syntax). */
  Remote(name: string): unknown
  /** Cordis Service base whose key the Typert Gateway reads. */
  TypertRemoteService: new (ctx: Context, serviceKey: string) => object
}

/**
 * The protocol is an optional peer: the host provides it, and a host that does
 * not must lose only the settings card (docs/adr/0011), never the gateway. A
 * static `import` cannot be caught — one unresolvable optional package would
 * fail this whole entry, and the host keeps that failure for the rest of the
 * process — so it is loaded through `require`, whose failure `try` sees. Node 24
 * can require a synchronous ESM graph, which this one is.
 *
 * A load is retried instead of remembered as a failure: installing or removing
 * another plugin rewrites the profile's `node_modules` for a moment, and a
 * resolution that fails inside that window must not cost the card for the rest
 * of the process (the gateway keeps running either way, so nothing else would
 * reveal it).
 */
let resolved: TypertProtocol | undefined

/** The host's protocol, loaded once and kept; undefined while a load has not succeeded. */
export function loadRemoteProtocol(): TypertProtocol | undefined {
  if (resolved !== undefined) return resolved
  try {
    const loaded = createRequire(import.meta.url)('@deepseek-ai/dsh-typert-protocol') as TypertProtocol | undefined
    if (typeof loaded?.Remote === 'function' && typeof loaded?.TypertRemoteService === 'function') resolved = loaded
  } catch {
    // left undefined: the caller retries at its next boundary
  }
  return resolved
}

/** Whether this host resolves the optional protocol; absent, the card is off and the gateway still runs. */
export function hasRemoteProtocol(): boolean {
  return loadRemoteProtocol() !== undefined
}

/** One Remote method's name, in the order the card's endpoints are marked. */
export const REMOTE_METHODS = ['overview', 'records', 'record', 'vendorView', 'providers', 'reset', 'sessionMasking'] as const

/**
 * What the settings card reads (design §7.4), through the typert Gateway as
 * `privacyGateway/overview` on the shared `/api` channel. Counts and hints
 * only: a record never has a value in it (docs/adr/0008).
 */

export interface OverviewRequest {
  /** How many of the latest records to send; 1–200, default 50. */
  limit?: number
  /** Only this session's records and sums (the sidebar panel, docs/adr/0021). */
  session?: string
}

export interface Overview {
  /** Masking is effectively on: the run switch (`/privacy on|off`) and the configuration both say so. */
  active: boolean
  /** Where the gateway intercepts on this host (config intercept, docs/adr/0040); absent on a host too old to say. */
  intercept?: 'stream' | 'dispatcher'
  secrets: boolean
  personal: boolean
  /** Records go to disk too. */
  record: boolean
  /** Values the table holds. */
  values: number
  stats: Stats
  /** The latest records, newest first. */
  recent: MaskRecord[]
  /** The session the sums and records are about; absent means every session. */
  session?: string
  /** The vendor view is on (config vendorView). */
  vendorView?: boolean
  /** Replies are restored before the session log is written (config restoreLog, docs/adr/0003); absent on a host too old to say. */
  restoreLog?: boolean
  /** The keys of the records whose body as it went is kept. */
  views?: number[]
  /** The sidebar tab is offered (config showPanel). */
  showPanel?: boolean
  /** Providers whose requests go on unmasked (config excludeProviders). */
  excludeProviders?: string[]
  /** With `session`: whether masking is on for that session (docs/adr/0023). */
  sessionMasking?: boolean
  /** The host half's own version; absent on a host too old to say. */
  version?: string
  /** What this host can answer (docs/adr/0039); absent on a host without the history query. */
  capabilities?: {
    historyQuery: boolean
    recordDetail: boolean
    evidence: boolean
  }
  /** The zone the card names its days in. */
  timeZone?: string
  /**
   * What this process has sent, per destination (docs/adr/0043). Counted here
   * rather than read from the records: those only hold what masking touched,
   * and the list is meant to show what went out unmasked too.
   */
  outbound?: OutboundSnapshot
}

/** One history query, as the card asks it (docs/adr/0039). */
export type RecordsRequest = QueryMode

/** One stored row, as the card shows it, with why it may not be opened. */
export interface RecordDetail {
  record: MaskRecord
  /** Why the row cannot be opened in the session, when it cannot. */
  navigation?: string
}

/** The ref of one stored row. */
export interface RecordRequest {
  ref?: unknown
}

export interface SessionMaskingRequest {
  session: string
  /** Masking on (the default) or off for this session. */
  on: boolean
}

export interface VendorViewRequest {
  /** The record's key. */
  key: number
}

/** A recorded request's body as the vendor got it, a warned value as its placeholder (docs/adr/0016). */
export interface VendorView {
  key: number
  body: string
}

/** One provider route with an adapter, as the excludeProviders choice lists it. */
export interface ProviderEntry {
  /** The provider route key (`deepseek`, `openai`, …). */
  id: string
  /** Its human-readable name. */
  name: string
}

/** What a reset cleared. */
export interface ResetResult {
  /** Day files deleted from disk. */
  files: number
}

/** What the service reads from the plugin. */
export interface OverviewSource {
  overview(limit: number, session?: string): Overview
  /** The providers with an adapter now (host `llm.listProviders()`). */
  providers?(): ProviderEntry[]
  /** The body kept for `key`, or null when the view is off or it is not kept. */
  vendorView?(key: number): VendorView | null
  /** Clears the records, the sums and the kept bodies, on disk too (docs/adr/0022). */
  reset?(): Promise<ResetResult>
  /** Turns masking on or off for one session (docs/adr/0023); the state after. */
  setSessionMasking?(session: string, on: boolean): boolean
  /** One history query, by its mode (docs/adr/0039). */
  records?(mode: RecordsRequest): Promise<QueryReply>
  /** One stored row by its ref, read again from disk (docs/adr/0039). */
  record?(ref: string): Promise<RecordDetail | null>
}

export const NAMESPACE = 'privacyGateway'

/** The longest session id the service takes. */
export const MAX_SESSION_ID = 128

/** A session id as the host makes them: up to MAX_SESSION_ID letters, digits, `_`, `.`, `:` or `-`. */
export function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_SESSION_ID && /^[\w.:-]+$/.test(id)
}

export function clampLimit(limit: unknown): number {
  return typeof limit === 'number' && Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 50
}

/** The days a query may name, as the day files are named. */
function isDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

/** The events a query narrows by. */
const EVENTS = new Set(['all', 'anomalies', 'unmapped', 'exfil', 'failed'])

/**
 * The mode a request names, or undefined when it names none this host knows.
 * A mode is one shape or the other: a start carries the range, anything else
 * carries the handle it goes on with, so neither can be read as the other. A
 * page names one start: the cursor this host handed out, or the snapshot and
 * the row a reader jumped to, never both.
 */
export function parseMode(value: unknown): RecordsRequest | undefined {
  const m = (value as { mode?: unknown } | null)?.mode
  if (m === 'start') {
    const req = value as { from?: unknown; to?: unknown; event?: unknown; session?: unknown; limit?: unknown }
    if (!isDay(req.from) || !isDay(req.to) || req.from > req.to) return undefined
    if (typeof req.event !== 'string' || !EVENTS.has(req.event)) return undefined
    if (req.session !== undefined && (typeof req.session !== 'string' || req.session === '' || !isSessionId(req.session))) return undefined
    return {
      mode: 'start',
      from: req.from,
      to: req.to,
      event: req.event as QueryEvent,
      ...(typeof req.session === 'string' ? { session: req.session } : {}),
      ...(typeof req.limit === 'number' ? { limit: req.limit } : {}),
    }
  }
  if (m === 'page') {
    const req = value as { cursor?: unknown; snapshotId?: unknown; index?: unknown; limit?: unknown }
    let limit: number | undefined
    if (req.limit !== undefined) {
      if (typeof req.limit !== 'number' || !Number.isSafeInteger(req.limit) || req.limit < 1 || req.limit > MAX_LIMIT) return undefined
      limit = req.limit
    }
    const size = limit === undefined ? {} : { limit }
    if (typeof req.cursor === 'string' && req.cursor !== '') {
      return req.snapshotId === undefined && req.index === undefined ? { mode: 'page', cursor: req.cursor, ...size } : undefined
    }
    if (typeof req.snapshotId === 'string' && req.snapshotId !== '' && typeof req.index === 'number' && Number.isSafeInteger(req.index) && req.index >= 0) {
      return req.cursor === undefined ? { mode: 'page', snapshotId: req.snapshotId, index: req.index, ...size } : undefined
    }
    return undefined
  }
  if (m === 'poll' || m === 'resume' || m === 'partial' || m === 'cancel') {
    const queryId = (value as { queryId?: unknown }).queryId
    return typeof queryId === 'string' && queryId !== '' ? { mode: m, queryId } : undefined
  }
  return undefined
}

/** What one mounted card service answers; the class below and the entry's factory both produce this. */
export interface PrivacyGatewayServiceInstance {
  readonly source: OverviewSource
  overview(request: OverviewRequest): Promise<Overview>
  providers(): Promise<ProviderEntry[]>
  reset(): Promise<ResetResult>
  sessionMasking(request: SessionMaskingRequest): Promise<{ on: boolean }>
  records(request: RecordsRequest): Promise<QueryReply>
  record(request: RecordRequest): Promise<RecordDetail | null>
  vendorView(request: VendorViewRequest): Promise<VendorView | null>
}

/** The class `ctx.plugin` mounts; built from a protocol, so a retried load still yields a working card. */
export interface PrivacyGatewayServiceClass {
  new (ctx: Context, source: OverviewSource): PrivacyGatewayServiceInstance
}

/** The instance type, so a caller can name what `ctx.get(NAMESPACE)` hands back. */
export type PrivacyGatewayService = PrivacyGatewayServiceInstance

/**
 * The Remote service, built against `protocol`: it must extend that package's
 * own `Service` base (the Gateway reads the `typertRemote` binding off it), so
 * the class is defined here and not at the top of the module, where a failed
 * load would leave it extending a stand-in for good.
 */
export function createPrivacyGatewayService(protocol: TypertProtocol): PrivacyGatewayServiceClass {
  const mark = remoteMarker(protocol)
  class PrivacyGatewayService extends protocol.TypertRemoteService {
    // a plain field: cordis hands the service out behind a Proxy, which a #field does not survive
    readonly source: OverviewSource

    constructor(ctx: Context, source: OverviewSource) {
      super(ctx, NAMESPACE)
      this.source = source
    }

    /** The state, the sums and the latest records; with `session`, only that session's. */
    async overview(request: OverviewRequest): Promise<Overview> {
      const session = typeof request?.session === 'string' && request.session !== '' ? request.session : undefined
      return this.source.overview(clampLimit(request?.limit), session)
    }

    /** The providers with an adapter, for the excludeProviders choice. */
    async providers(): Promise<ProviderEntry[]> {
      return this.source.providers?.() ?? []
    }

    /** Clears the history; the value table stays, so replies on their way are still restored. */
    async reset(): Promise<ResetResult> {
      if (!this.source.reset) throw new Error('reset is not offered')
      return this.source.reset()
    }

    /** Turns masking on or off for one session; answers whether it is on now. */
    async sessionMasking(request: SessionMaskingRequest): Promise<{ on: boolean }> {
      const session = request?.session
      // the id is written to the switch file and the log: one the host would not make is refused
      if (!isSessionId(session) || typeof request?.on !== 'boolean') throw new Error(`a session id (1–${MAX_SESSION_ID} of A–Z, a–z, 0–9, _ . : -) and on: true|false are needed`)
      if (!this.source.setSessionMasking) throw new Error('per-session masking is not offered')
      return { on: this.source.setSessionMasking(session, request.on) }
    }

    /** One history query (docs/adr/0039); the answer says whether it is built, paused or done. */
    async records(request: RecordsRequest): Promise<QueryReply> {
      if (!this.source.records) throw new Error('history query is not offered')
      const mode = parseMode(request)
      if (!mode) throw new Error('a query mode and the fields it names are needed')
      return this.source.records(mode)
    }

    /** One stored row by its ref, or null when it is no longer held (docs/adr/0039). */
    async record(request: RecordRequest): Promise<RecordDetail | null> {
      if (!this.source.record) throw new Error('record detail is not offered')
      const ref = request?.ref
      if (typeof ref !== 'string' || ref === '') throw new Error('a record ref is needed')
      return this.source.record(ref)
    }

    /** One recorded request as the vendor got it, or null. */
    async vendorView(request: VendorViewRequest): Promise<VendorView | null> {
      const key = request?.key
      if (typeof key !== 'number' || !Number.isSafeInteger(key)) return null
      return this.source.vendorView?.(key) ?? null
    }
  }
  for (const method of REMOTE_METHODS) mark(PrivacyGatewayService, method)
  return PrivacyGatewayService as unknown as PrivacyGatewayServiceClass
}


/**
 * Marks `overview` as a Remote method, as `@Remote('overview')` would: Node
 * runs this source as it is (type stripping has no decorators), so the
 * decorator is applied by hand. Its initializer records the marker on the
 * prototype, which is what the Gateway's source mode reads.
 */
function remoteMarker(protocol: TypertProtocol): (cls: { prototype: object }, method: string) => void {
  return (cls, method) => {
    const inits: Array<() => void> = []
    const decorate = protocol.Remote(method) as unknown as (value: unknown, context: unknown) => void
    decorate((cls.prototype as Record<string, unknown>)[method], {
      kind: 'method',
      name: method,
      static: false,
      private: false,
      metadata: undefined,
      access: { has: (o: object) => method in o, get: (o: Record<string, unknown>) => o[method] },
      addInitializer: (fn: () => void) => inits.push(fn),
    })
    const probe = Object.create(cls.prototype) as object
    for (const fn of inits) fn.call(probe)
  }
}

/**
 * The class the entry mounts when the protocol is there at load time; the entry
 * builds its own from `createPrivacyGatewayService` so a retried load still gets
 * a working card.
 */
export const PrivacyGatewayService: PrivacyGatewayServiceClass | undefined = (() => {
  const protocol = loadRemoteProtocol()
  return protocol === undefined ? undefined : createPrivacyGatewayService(protocol)
})()
