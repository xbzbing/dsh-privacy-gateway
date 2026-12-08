import { types as utilTypes } from 'node:util'

import { Agent, Dispatcher, Dispatcher1Wrapper, FormData as UndiciFormData, getGlobalDispatcher, setGlobalDispatcher } from 'undici'

import { EgressInterceptor, type EgressOptions } from './egress/intercept.ts'
import { RequestBlocked, type Exchange, type RedactionEngine } from './engine.ts'
import { EGRESS_CODE, PrivacyGatewayError } from './errors.ts'
import { errorName, type GatewayLogger } from './logger.ts'
import type { OutboundEntry, OutboundTracker } from './outbound.ts'
import { bypassedProvider, inModelCall } from './providers.ts'
import { codingsOf, decodeBody, UnknownCoding } from './transport/coding.ts'
import { ReplyDecoder } from './transport/decoder.ts'
import { MAX_MODEL_BODY_BYTES, MAX_REPLY_BYTES, ReplyTooLarge } from './transport/limits.ts'
import { BodyTooLarge, BufferedRequest, RequestController } from './transport/request.ts'
import { connectTarget, isTunnel, requestInfo, targetHost } from './transport/target.ts'
import { editHeaders, failRequest, headerValue } from './transport/wire.ts'

// what the plugin and its callers have always imported from here, now that the
// helpers live where both halves can reach them
export { EGRESS_CODE, PrivacyGatewayError } from './errors.ts'
export { errorName, type GatewayLogger } from './logger.ts'
export { decodeBody } from './transport/coding.ts'
export { editHeaders } from './transport/wire.ts'
export type { EgressOptions, EgressSnapshot } from './egress/intercept.ts'

type Options = Dispatcher.DispatchOptions
type Handler = Dispatcher.DispatchHandler
type Controller = Dispatcher.DispatchController
type IncomingHeaders = Parameters<NonNullable<Handler['onResponseStart']>>[2]

/** The egress path as one request reads it: one snapshot, so a body cannot be checked against two different settings. */
/** `logger` with whatever its `warn` throws dropped. */
function quiet(logger: GatewayLogger): GatewayLogger {
  return {
    warn: (...args: unknown[]) => {
      try {
        logger.warn(...args)
      } catch {
        // a log line is never worth a request
      }
    },
  }
}

export interface MaskingDispatcherOptions {
  /** Canonical `host` or `host:port` entries never rewritten (see `normalizeEgressHost`). */
  excludeHosts?: readonly string[]
  /** True for a request that goes on as it is, whatever it holds: one a provider in excludeProviders sends (docs/adr/0018). */
  skip?: () => boolean
  /** The one-way egress path, when configured (docs/adr/0042). */
  egress?: EgressOptions
  /**
   * Where every request this process dispatches is counted (docs/adr/0043).
   * Observation only: a request's handling never depends on it.
   */
  outbound?: OutboundTracker
  /**
   * Whether this is the request that should say `provider` goes out unmasked:
   * the gateway is given the one both halves share, so a provider is named once
   * even when it passed the other half's listener too (docs/adr/0018).
   */
  announceExcluded?: (provider: string) => boolean
  /**
   * Whether the model path's masking is done by the other half right now
   * (docs/adr/0040): a request this layer lets by then left masked, just not
   * here, and the outbound list must not call it "sent as it came".
   */
  delegated?: () => boolean
  /** The most bytes one model request body may hold (docs/adr/0044); the tests need it small. */
  maxBodyBytes?: number
  /** The most bytes one reply may hold while it is restored (docs/adr/0044). */
  maxReplyBytes?: number
  logger?: GatewayLogger
}

const wrapHandler = (Dispatcher1Wrapper as unknown as { wrapHandler(h: unknown): Handler }).wrapHandler

const utf8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Marks a request the gateway passed on, with the layer it went to. Object
 * spread copies it, so a layer on top of the gateway that sends the request
 * back through it is recognised.
 */
const kHop = Symbol('dsh-privacy-gateway.hop')

/** Marks a gateway, from this copy of the plugin or another (a reload, a second install). */
const kGateway = Symbol.for('dsh-privacy-gateway.gateway')

interface GatewayLike extends Dispatcher {
  readonly [kGateway]: true
  bypass: boolean
  handback(): Dispatcher
}

function isGateway(d: unknown): d is GatewayLike {
  return typeof d === 'object' && d !== null && (d as Partial<GatewayLike>)[kGateway] === true && typeof (d as Partial<GatewayLike>).handback === 'function'
}

/**
 * `d`, or, where it is a disposed gateway, what that one handed back: a new
 * gateway goes on top of the dispatcher an old one was on, never on the old
 * one, so reloads do not stack gateways.
 */
function unwrapDisposed(d: Dispatcher): Dispatcher {
  const seen = new Set<Dispatcher>()
  while (isGateway(d) && d.bypass && !seen.has(d)) {
    seen.add(d)
    d = d.handback()
  }
  return d
}

function incomingValue(headers: IncomingHeaders, name: string): string {
  const v = (headers as Record<string, string | string[] | undefined> | undefined)?.[name]
  return Array.isArray(v) ? v.join(', ') : (v ?? '')
}

/** `headers` without the headers in `names` (lower case). */
function withoutHeaders(headers: IncomingHeaders, names: readonly string[]): IncomingHeaders {
  const out: Record<string, unknown> = { ...(headers as Record<string, unknown>) }
  for (const n of names) delete out[n]
  return out as IncomingHeaders
}

/** `controller` with the headers in `names` (lower case) taken out of its raw headers, which fetch reads in place of `headers`. */
function withoutRaw(controller: Controller, names: readonly string[]): Controller {
  const raw = controller.rawHeaders
  if (!Array.isArray(raw)) return controller
  const kept: Array<Buffer | string> = []
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (names.includes(String(raw[i]).toLowerCase())) continue
    kept.push(raw[i] as Buffer | string, raw[i + 1] as Buffer | string)
  }
  return new Proxy(controller, {
    get(target, key) {
      if (key === 'rawHeaders') return kept
      const v: unknown = Reflect.get(target, key)
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
}

// ---- request body --------------------------------------------------------------

type Body = Options['body']

const FORM_METHODS = ['append', 'delete', 'get', 'getAll', 'has', 'set'] as const
const formHas = [UndiciFormData.prototype.has, globalThis.FormData.prototype.has]

const UNSAFE_BODY_PROPERTY = Symbol('unsafe body property')

/** Accessors and proxies cannot provide a stable classification across the gateway and undici. */
function bodyDataProperty(body: object, key: PropertyKey): unknown {
  const seen = new Set<object>()
  let current: object | null = body
  while (current !== null) {
    if (utilTypes.isProxy(current) || seen.has(current)) return UNSAFE_BODY_PROPERTY
    seen.add(current)
    const descriptor = Object.getOwnPropertyDescriptor(current, key)
    if (descriptor) return Object.hasOwn(descriptor, 'value') ? descriptor.value : UNSAFE_BODY_PROPERTY
    current = Object.getPrototypeOf(current) as object | null
  }
  return undefined
}

/** Match stable undici multipart data properties, then validate the native internal brand. */
function isMultipartBody(body: Body): boolean {
  if (typeof body !== 'object' || body === null || utilTypes.isProxy(body)) return false
  // Undici treats stream-shaped bodies before considering FormData.
  const pipe = bodyDataProperty(body, 'pipe')
  const on = bodyDataProperty(body, 'on')
  if (pipe === UNSAFE_BODY_PROPERTY || on === UNSAFE_BODY_PROPERTY || (typeof pipe === 'function' && typeof on === 'function')) return false
  if (bodyDataProperty(body, Symbol.toStringTag) !== 'FormData' || !FORM_METHODS.every((name) => typeof bodyDataProperty(body, name) === 'function')) return false
  for (const has of formHas) {
    try {
      has.call(body as UndiciFormData, '')
      return true
    } catch {
      // A prototype, tag or shadowed method cannot supply the native internal brand.
    }
  }
  return false
}

function isReadableBody(body: Body): boolean {
  return body != null && !isMultipartBody(body)
}

/** Delivers `err` to a handler whose request was never dispatched. */
// ---- reply ---------------------------------------------------------------------

/** The reply kinds that are restored: `whole` at its end, `stream` event by event, `lines` one JSON document per line. */
type ReplyMode = 'pass' | 'stream' | 'lines' | 'whole'

function replyMode(type: string): ReplyMode {
  if (type.includes('event-stream')) return 'stream'
  if (type.includes('ndjson') || type.includes('jsonl') || type.includes('json-seq')) return 'lines'
  return type.includes('json') ? 'whole' : 'pass'
}

/**
 * Passes a model reply on: with the placeholders in it put back while the
 * exchange is restoring, untouched when it is not — the log restore switch is
 * off then (docs/adr/0003), so the placeholders reach the agent and the
 * session log as they are. A `text/event-stream` goes line by line as it
 * arrives, an `application/x-ndjson` reply one line (one JSON document) at a
 * time, a JSON body whole at its end. Backpressure is the downstream handler's
 * own, through the same controller. While restoring, the gateway asks for an
 * unencoded reply (docs/adr/0025); one that comes compressed all the same is
 * decoded here and goes on unencoded. A coding there is no decoder for goes on
 * as it is, with a warning: the placeholders reach the agent, the secrets
 * never left.
 */
class RestoringHandler implements Handler {
  readonly #next: Handler
  readonly #exchange: Exchange
  readonly #finish: () => void
  readonly #logger: GatewayLogger | undefined
  /** The most bytes this reply may hold while it is kept (docs/adr/0044). */
  readonly #limit: number
  #mode: ReplyMode = 'pass'
  #stream: ReturnType<Exchange['streamRestorer']> | undefined
  #lines: { decoder: InstanceType<typeof TextDecoder>; buf: string } | undefined
  #chunks: Buffer[] = []
  /** The bytes those chunks hold, so the reply can stop at the size this process holds (docs/adr/0044). */
  #held = 0
  #view: Controller | undefined
  #decoder: ReplyDecoder | undefined
  #trailers: IncomingHeaders | undefined
  readonly #controller: RequestController
  #inputEnded = false
  #ending = false
  #output: Buffer[] = []
  #flushing = false
  /** The reply ended or failed, as the downstream handler was told: nothing more goes to it. */
  #done = false

  constructor(next: Handler, exchange: Exchange, logger: GatewayLogger | undefined, controller: RequestController, finish: () => void, limit = MAX_REPLY_BYTES) {
    this.#next = next
    this.#exchange = exchange
    this.#finish = finish
    this.#logger = logger
    this.#limit = limit
    this.#controller = controller
    controller.onAbort = (err) => this.#fail(err)
    controller.onResume = () => {
      this.#flush()
      this.#decoder?.resume()
      this.#resumeInput()
    }
  }

  #resumeInput(): void {
    if (!this.#done && !this.#inputEnded && !this.#controller.paused && !this.#decoder?.backpressured) this.#controller.target?.resume()
  }

  onRequestStart(controller: Controller, context: unknown): void {
    this.#next.onRequestStart?.(controller, context)
  }

  onRequestUpgrade(controller: Controller, statusCode: number, headers: IncomingHeaders, socket: Parameters<NonNullable<Handler['onRequestUpgrade']>>[3]): void {
    this.#next.onRequestUpgrade?.(controller, statusCode, headers, socket)
  }

  onResponseStarted(): void {
    this.#next.onResponseStarted?.()
  }

  onBodySent(chunk: Buffer): void {
    this.#next.onBodySent?.(chunk)
  }

  onRequestSent(): void {
    this.#next.onRequestSent?.()
  }

  onResponseStart(controller: Controller, statusCode: number, headers: IncomingHeaders, statusMessage?: string): void {
    const kind = replyMode(incomingValue(headers, 'content-type').toLowerCase())
    const codings = codingsOf(incomingValue(headers, 'content-encoding') || undefined)
    if (statusCode >= 200 && kind !== 'pass' && this.#exchange.restoring()) {
      if (codings.length > 0) {
        this.#decoder = ReplyDecoder.for(
          codings,
          (b) => this.#plain(b),
          () => this.#end(),
          (err: Error) => this.#fail(err instanceof ReplyTooLarge ? err : new PrivacyGatewayError('the reply is not in the content-encoding it names')),
          () => this.#controller.paused || this.#done || this.#controller.aborted,
          () => this.#resumeInput(),
          MAX_REPLY_BYTES,
        )
        if (this.#decoder === undefined) this.#logger?.warn(`dsh-privacy-gateway: reply is ${codings.join(', ')}-encoded, placeholders in it are not restored`)
      }
      if (codings.length === 0 || this.#decoder !== undefined) {
        this.#mode = kind
        if (kind === 'stream') this.#stream = this.#exchange.streamRestorer()
        if (kind === 'lines') this.#lines = { decoder: new TextDecoder('utf-8'), buf: '' }
      }
    }
    if (this.#mode === 'pass') {
      this.#view = controller
      this.#next.onResponseStart?.(controller, statusCode, headers, statusMessage)
      return
    }
    // the restored body has another length, and goes on unencoded
    const drop = this.#decoder === undefined ? ['content-length'] : ['content-length', 'content-encoding']
    this.#view = withoutRaw(controller, drop)
    this.#next.onResponseStart?.(this.#view, statusCode, withoutHeaders(headers, drop), statusMessage)
  }

  onResponseData(controller: Controller, chunk: Buffer): void {
    if (this.#done) return
    if (this.#mode === 'pass') {
      this.#next.onResponseData?.(this.#view ?? controller, chunk)
      return
    }
    if (this.#decoder) {
      if (!this.#decoder.write(chunk)) this.#controller.target?.pause()
    } else this.#plain(chunk)
  }

  /** One piece of the reply as the vendor wrote it, before any coding. */
  #plain(chunk: Buffer): void {
    if (this.#done) return
    if (this.#mode === 'whole') {
      // A reply held to be restored is held whole: a vendor that sends more
      // than this fails its own reply rather than sizing this process
      // (docs/adr/0044).
      this.#held += chunk.length
      if (this.#held > this.#limit) {
        this.#fail(new ReplyTooLarge(this.#limit))
        return
      }
      this.#chunks.push(chunk)
      return
    }
    // A restorer that throws on one event is handled as the other two modes
    // handle it: the reply goes on with its placeholders, and the error names
    // nothing from the body (docs/adr/0008).
    let out = ''
    if (this.#mode === 'lines') out = this.#pushLines(chunk)
    else {
      try {
        out = this.#stream?.push(chunk) ?? ''
      } catch (err) {
        this.#logger?.warn(`dsh-privacy-gateway: a reply event could not be restored (${errorName(err)}); it goes on with its placeholders`)
        out = chunk.toString('utf8')
      }
    }
    this.#send(out)
  }

  #send(out: string): void {
    if (out !== '') this.#output.push(Buffer.from(out, 'utf8'))
    this.#flush()
  }

  /** Output and completion remain pending until the consumer resumes; abort discards both. */
  #flush(): void {
    if (this.#flushing || this.#done || !this.#view) return
    this.#flushing = true
    try {
      while (!this.#done && !this.#controller.paused && this.#output.length > 0) {
        this.#next.onResponseData?.(this.#view, this.#output.shift() as Buffer)
      }
      if (!this.#done && !this.#controller.paused && this.#ending && this.#output.length === 0) {
        this.#done = true
        this.#finish()
        this.#next.onResponseEnd?.(this.#view, this.#trailers ?? {})
      }
    } catch (err) {
      this.#fail(err instanceof Error ? err : new Error('response callback failed'))
    } finally { this.#flushing = false }
  }

  #pushLines(chunk: Buffer | undefined): string {
    const l = this.#lines
    if (!l) return ''
    l.buf += chunk === undefined ? l.decoder.decode() : l.decoder.decode(chunk, { stream: true })
    // One line is one JSON document; a reply that never ends a line must not
    // grow this buffer without bound (docs/adr/0044).
    if (l.buf.length > this.#limit) {
      this.#fail(new ReplyTooLarge(this.#limit))
      return ''
    }
    const cut = chunk === undefined ? l.buf.length : l.buf.lastIndexOf('\n') + 1
    if (cut === 0) return ''
    const ready = l.buf.slice(0, cut)
    l.buf = l.buf.slice(cut)
    return ready
      .split(/(?<=\n)/)
      .map((line) => this.#restoreLine(line))
      .join('')
  }

  #restoreLine(line: string): string {
    const m = /\r?\n$/.exec(line)
    const doc = m ? line.slice(0, m.index) : line
    if (doc.trim() === '') return line
    try {
      return this.#exchange.restoreBody(doc) + (m?.[0] ?? '')
    } catch (err) {
      this.#logger?.warn(`dsh-privacy-gateway: a reply line could not be restored (${errorName(err)}); it goes on with its placeholders`)
      return line
    }
  }

  onResponseEnd(controller: Controller, trailers: IncomingHeaders): void {
    if (this.#done) return
    this.#view ??= controller
    this.#trailers = trailers
    this.#inputEnded = true
    if (this.#decoder) this.#decoder.end()
    else this.#end()
  }

  #end(): void {
    if (this.#done || this.#ending) return
    if (this.#mode === 'stream') {
      try {
        this.#send(this.#stream?.end() ?? '')
      } catch (err) {
        // the tail is lost, the reply is not: an event that cannot be put back is
        // left as it came rather than costing the whole reply (docs/adr/0008)
        this.#logger?.warn(`dsh-privacy-gateway: the end of a reply could not be restored (${errorName(err)}); it goes on with its placeholders`)
      }
    } else if (this.#mode === 'lines') {
      this.#send(this.#pushLines(undefined))
    } else if (this.#mode === 'whole') {
      const raw = Buffer.concat(this.#chunks)
      this.#chunks = []
      this.#held = 0
      let body: Buffer = raw
      try {
        body = Buffer.from(this.#exchange.restoreBody(utf8.decode(raw)), 'utf8')
      } catch (err) {
        // not UTF-8, or the restorer failed: on as it came, placeholders and all; the error may quote the body, so only its name is logged
        this.#logger?.warn(`dsh-privacy-gateway: a JSON reply could not be restored (${errorName(err)}); it goes on with its placeholders`)
      }
      if (body.length > 0) this.#output.push(body)
    }
    this.#ending = true
    this.#flush()
  }

  /** The decoder failed: the reply is cut off upstream and fails downstream. */
  #fail(err: Error): void {
    if (this.#done) return
    if (err instanceof ReplyTooLarge) this.#logger?.warn(`dsh-privacy-gateway: ${err.message}; the reply is not restored and fails downstream`)
    this.#done = true
    this.#decoder?.destroy()
    this.#output = []
    this.#chunks = []
    this.#held = 0
    this.#finish()
    try {
      this.#view?.abort(err)
    } catch {
      // the connection is gone already
    }
    this.#next.onResponseError?.(this.#view as Controller, err)
  }

  onResponseError(controller: Controller, err: Error): void {
    if (this.#done) return
    this.#done = true
    this.#decoder?.destroy()
    this.#output = []
    this.#chunks = []
    this.#held = 0
    this.#finish()
    this.#next.onResponseError?.(this.#view ?? controller, err)
  }
}

// ---- dispatcher ----------------------------------------------------------------

function tunnelName(opts: Options): string {
  const u = typeof opts.upgrade === 'string' ? opts.upgrade : ''
  return /^[\w.+-]{1,32}$/.test(u) ? u : String(opts.method).toUpperCase() === 'CONNECT' ? 'CONNECT' : 'upgraded'
}

function isClosed(d: Dispatcher): boolean {
  const s = d as unknown as { closed?: boolean; destroyed?: boolean }
  return s.closed === true || s.destroyed === true
}

/**
 * A connection layer that carries requests right now, for the global slot when
 * every dispatcher it could inherit is closed (docs/adr/0012).
 */
function freshDispatcher(): Dispatcher {
  return new Agent()
}

/**
 * Where a layer under the gateway goes (docs/adr/0012). `route` layers choose
 * where a request goes (oc2dsh's egress pool) and come first; `proxy` layers
 * make the connection (dsh-http-proxy's agent, the dispatcher the gateway was
 * installed on) and come last. Within a role the layer chained last comes
 * first.
 */
export type LayerRole = 'route' | 'proxy'

export interface ChainOptions {
  /** Default `route` for a layer new to the chain; a layer already in it keeps its role unless one is given. */
  role?: LayerRole
}

/** One layer under the gateway, as `downstreams()` lists it. */
export interface LayerInfo {
  readonly dispatcher: Dispatcher
  readonly role: LayerRole
  readonly closed: boolean
}

interface Layer {
  d: Dispatcher
  role: LayerRole
  seq: number
}

const RANK: Record<LayerRole, number> = { route: 0, proxy: 1 }

/**
 * The gateway: an undici dispatcher chained in front of whatever dispatcher
 * was global before it (docs/adr/0001). A POST whose body is a JSON model
 * request goes on masked, its reply restored while the exchange is restoring
 * (the log restore switch, docs/adr/0003); everything else goes on
 * untouched. An upgrade a model call opens (the Codex WebSocket) is refused
 * (docs/adr/0025); one a plugin opens outside a call — dsh-im-infoflow's
 * inbound, say — is let through unmasked, with one warn per host
 * (docs/adr/0032). A request an excluded provider sends is let through
 * unmasked, with one warn per provider (docs/adr/0034). Masking that throws
 * fails the request instead of sending it (docs/adr/0005). The layers under it
 * are ordered by role (docs/adr/0012).
 */
export class MaskingDispatcher extends Dispatcher {
  readonly #engine: RedactionEngine
  readonly #excludeHosts: readonly string[]
  readonly #skip: (() => boolean) | undefined
  readonly #egress: EgressInterceptor | undefined
  readonly #outbound: OutboundTracker | undefined
  readonly #delegated: (() => boolean) | undefined
  readonly #maxBodyBytes: number
  readonly #maxReplyBytes: number
  readonly #logger: GatewayLogger | undefined
  /** Whether the outbound list has already said it failed: one line, not one per request (docs/adr/0043). */
  #outboundWarned = false
  /** Whether the layer question has already been reported broken: a different failure, said once on its own. */
  #delegatedWarned = false
  #layers: Layer[]
  readonly #fallback: Dispatcher
  /** The fresh layer `handback()` made because the fallback was closed, so repeated handbacks share one. */
  #replacement: Dispatcher | undefined
  #seq = 0
  #order: Layer[] | undefined
  /** Hosts a tunnel was let through to: each warned about once, however often it reconnects. */
  readonly #warnedTunnels = new Set<string>()
  /** Providers whose unmasked requests were reported: once each, however many requests (docs/adr/0034). */
  readonly #warnedProviders = new Set<string>()
  readonly #announceExcluded: ((provider: string) => boolean) | undefined
  /** Set once the gateway is disposed: every request that still reaches it (through a layer that holds it) passes through. */
  bypass = false
  readonly [kGateway] = true
  /** Run before each request: installGateway puts the gateway back on top if it was replaced. */
  heal: (() => void) | undefined

  constructor(downstream: Dispatcher, engine: RedactionEngine, options: MaskingDispatcherOptions = {}) {
    super()
    this.#layers = [{ d: downstream, role: 'proxy', seq: 0 }]
    this.#fallback = downstream
    this.#engine = engine
    this.#excludeHosts = options.excludeHosts ?? []
    this.#skip = options.skip
    this.#outbound = options.outbound
    this.#delegated = options.delegated
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_MODEL_BODY_BYTES
    this.#maxReplyBytes = options.maxReplyBytes ?? MAX_REPLY_BYTES
    this.#announceExcluded = options.announceExcluded
    // a logger that throws must not keep a failed request from failing
    this.#logger = options.logger && quiet(options.logger)
    // built after the logger: the egress path reports what it lets through
    this.#egress =
      options.egress === undefined
        ? undefined
        : new EgressInterceptor({ engine, options: options.egress, downstream: () => this.downstream(), hop: kHop, ...(this.#logger === undefined ? {} : { logger: this.#logger }) })
    // An engine that cannot mask egress refuses every body bound for a store
    // rather than sending one: say so once, where it is installed, instead of
    // leaving each request to fail on its own (docs/adr/0042).
    if (this.#egress !== undefined && typeof engine.maskEgress !== 'function') {
      this.#logger?.warn('dsh-privacy-gateway: this engine cannot mask egress, so every body bound for an egress host will be refused')
    }
  }

  /**
   * Puts `d` under the gateway, by its role. Chaining a layer already there
   * again makes it the first of its role, with the role given if one is.
   */
  chainTo(d: Dispatcher, options: ChainOptions = {}): void {
    if (d === (this as Dispatcher)) return
    const had = this.#layers.find((l) => l.d === d)
    if (had) {
      had.seq = ++this.#seq
      // The last usable connection layer cannot become a route-only layer.
      if (options.role && !(had.role === 'proxy' && options.role === 'route' && !this.#hasOtherProxy(d))) had.role = options.role
    } else {
      this.#layers.push({ d, role: options.role ?? 'route', seq: ++this.#seq })
    }
    this.#order = undefined
  }

  /** Puts a dispatcher found on top of the gateway under it, as a `proxy` layer; one already there stays where it is. */
  adopt(d: Dispatcher): void {
    if (d === (this as Dispatcher) || this.#layers.some((l) => l.d === d)) return
    // A closed layer serves nothing, and the last layer is where requests fall
    // back when every hop is closed: adopting one would keep the outage.
    if (isClosed(d)) return
    this.chainTo(d, { role: 'proxy' })
  }

  #hasOtherProxy(d: Dispatcher): boolean {
    return this.#layers.some((l) => l.d !== d && l.role === 'proxy' && !isClosed(l.d))
  }

  /** Takes `d` out from under the gateway; the last layer and last usable proxy stay. */
  release(d: Dispatcher): boolean {
    const i = this.#layers.findIndex((l) => l.d === d)
    if (i < 0 || this.#layers.length === 1) return false
    if (this.#layers[i]?.role === 'proxy' && !this.#hasOtherProxy(d)) return false
    this.#layers.splice(i, 1)
    this.#order = undefined
    return true
  }

  #ordered(): Layer[] {
    return (this.#order ??= [...this.#layers].sort((a, b) => RANK[a.role] - RANK[b.role] || b.seq - a.seq))
  }

  /** The first open layer after `after` in the order (from the top when absent), or undefined. */
  #next(after?: Dispatcher): Dispatcher | undefined {
    const order = this.#ordered()
    let i = after === undefined ? 0 : order.findIndex((l) => l.d === after) + 1
    // `after` not there (released while a request was on its way through it): from the top
    for (; i < order.length; i++) {
      const l = order[i] as Layer
      if (l.d !== after && !isClosed(l.d)) return l.d
    }
    return undefined
  }

  /**
   * What the global dispatcher goes back to when the gateway is taken out:
   * the first open `proxy` layer, the one that would be global had the gateway
   * never been installed (the last dispatcher found on top of it, else the one
   * it was installed on). Never a `route` layer, which only works under the
   * gateway.
   */
  handback(): Dispatcher {
    const proxies = this.#ordered().filter((l) => l.role === 'proxy')
    const open = proxies.find((l) => !isClosed(l.d))?.d
    if (open !== undefined) return open
    // The layer the gateway was installed on can be closed while the gateway is
    // live: a plugin that owned the slot swaps its own generation and closes the
    // old router. Handing that one back points the global slot at a corpse, so
    // every fetch in the process fails with the dead layer's own error until the
    // host restarts (docs/adr/0012).
    if (!isClosed(this.#fallback)) return this.#fallback
    if (this.#replacement === undefined || isClosed(this.#replacement)) {
      this.#logger?.warn('dsh-privacy-gateway: the dispatcher this gateway was installed on was closed under it; handing back a fresh dispatcher instead')
      this.#replacement = freshDispatcher()
    }
    return this.#replacement
  }

  /** The dispatcher requests go on to: the first open layer, or the last one when all are closed. */
  downstream(): Dispatcher {
    return this.#next() ?? (this.#ordered().at(-1) as Layer).d
  }

  /** The layer a request goes on to after `d`, the next open one in the order; undefined after the last. */
  below(d: Dispatcher): Dispatcher | undefined {
    return this.#next(d)
  }

  /** The layers under the gateway, in the order requests try them. */
  downstreams(): readonly LayerInfo[] {
    return this.#ordered().map((l) => ({ dispatcher: l.d, role: l.role, closed: isClosed(l.d) }))
  }

  override dispatch(opts: Options, handler: Handler): boolean {
    const hop = (opts as Options & { [kHop]?: Dispatcher })[kHop]
    if (hop !== undefined) {
      // back through a layer that sits on top of the gateway (one composed
      // from it, or one that captured it as its own previous): the request
      // was handled on its way in, so it goes on to the layer after that one,
      // never round again
      const next = this.#next(hop)
      if (next === undefined) {
        failRequest(wrapHandler(handler), new PrivacyGatewayError('dispatcher loop: the last layer under the gateway routes back to it'))
        return true
      }
      return next.dispatch({ ...opts, [kHop]: next } as Options, handler)
    }
    if (!this.bypass) this.heal?.()
    // Noted before any path decides what happens to it: the outbound list is
    // there to show the requests masking never touched as well (docs/adr/0043).
    const out = this.#noteOutbound(opts)
    // A one-way request to a store is decided before any model bypass: a
    // session or provider switch must never hand a memory service content the
    // user asked this gateway to mask (docs/adr/0042).
    const egress = this.bypass ? undefined : this.#egress?.target(opts)
    if (egress !== undefined) {
      if (isTunnel(opts)) {
        // the bytes after an upgrade never reach the gateway, and a store is
        // not a transport this gateway may leave a body to unmasked
        this.#logger?.warn(`dsh-privacy-gateway: a ${tunnelName(opts)} connection to egress host ${egress.host} was refused: its messages cannot be masked`)
        failRequest(wrapHandler(handler), new PrivacyGatewayError('a WebSocket or other upgraded connection to an egress host cannot be masked, it was not opened', undefined, EGRESS_CODE))
        out?.verdict('refused')
        return true
      }
      if (this.#egress?.carries(opts) === true) {
        // the interceptor fails its own request on every path it knows; this
        // catches the one it does not, so a caller is never left waiting. The
        // verdict comes back from the path that decided it: a body it refused
        // never left, and the list must not say it did (docs/adr/0043).
        void this.#egress.intercept(opts, wrapHandler(handler), egress).then(
          (verdict) => out?.verdict(verdict),
          (err: unknown) => {
            out?.verdict('refused')
            failRequest(wrapHandler(handler), err instanceof Error ? err : new Error(String(err)))
          },
        )
        return true
      }
    }
    // An explicit bypass comes first, then the call: a tunnel is refused only where masking would
    // apply and a model call opened it. This order is the rule, not an optimisation — /privacy off
    // or a session with masking off must let a model call's tunnel by too (docs/adr/0032).
    if (!this.bypass && isTunnel(opts) && !this.#passes(opts)) {
      const host = targetHost(opts)?.host ?? 'an unknown host'
      if (inModelCall()) {
        // a model call's WebSocket (or any upgraded or tunnelled connection) carries its messages past
        // the dispatcher, where they cannot be masked: it is not opened (docs/adr/0025); Codex falls back to SSE
        this.#logger?.warn(`dsh-privacy-gateway: a ${tunnelName(opts)} connection to ${host} was refused: its messages cannot be masked`)
        failRequest(wrapHandler(handler), new PrivacyGatewayError('a WebSocket or other upgraded connection cannot be masked, it was not opened', undefined, 'DSH_PRIVACY_GATEWAY_UPGRADE_REFUSED'))
        out?.verdict('refused')
        return true
      }
      // an upgrade outside any model call is some plugin's own connection (dsh-im-infoflow's
      // inbound, for one): no model request is in it, so it was let through, unmasked (docs/adr/0032).
      // An inbound that reconnects would say so every second; one warn per host is enough.
      if (!this.#warnedTunnels.has(host)) {
        if (this.#warnedTunnels.size >= 32) this.#warnedTunnels.clear()
        this.#warnedTunnels.add(host)
        this.#logger?.warn(`dsh-privacy-gateway: a ${tunnelName(opts)} connection to ${host} was let through: its messages are not masked, and neither are those of further connections to it`)
      }
    }
    const next = this.downstream()
    if (this.bypass || !this.#maskable(opts)) return this.#handOn(next, opts, handler, out)
    if (this.#passes(opts)) {
      // A request an excluded provider sends goes out as it is (docs/adr/0018), and no record
      // shows it: said once for that provider, so the user learns this one is not masked
      // (docs/adr/0034). Masking off and a session's own switch are told where they are turned off.
      this.#noteUnmasked()
      // Not "sent as it came" when the other half is the one masking this
      // process: the body left masked, at a layer this one cannot see
      // (docs/adr/0040, 0043).
      const handedElsewhere = this.#maskedElsewhere()
      const sent = this.#handOn(next, opts, handler, out)
      if (handedElsewhere) out?.verdict('stream')
      return sent
    }
    void this.#intercept(opts, wrapHandler(handler), out)
    return true
  }

  /**
   * Hands one request to the layer under the gateway and says it did not go
   * when that layer throws: a layer closed under the gateway is a real case
   * (docs/adr/0012), and the outbound list must not report a request it never
   * carried (docs/adr/0043).
   */
  #handOn(next: Dispatcher, opts: Options, handler: Handler, out: OutboundEntry | undefined): boolean {
    try {
      return next.dispatch({ ...opts, [kHop]: next } as Options, handler)
    } catch (err) {
      out?.verdict('refused')
      throw err
    }
  }

  /**
   * Whether the model path's masking is the other half's job for this request.
   * It has to be a model call: a plugin's own JSON POST goes by this layer
   * without ever passing `llm/stream`, and calling that "handed to the stream
   * layer" would be the same false answer in the other direction
   * (docs/adr/0032, 0043). A callback that throws counts as "not this layer's
   * job", because observation may not fail a request.
   */
  #maskedElsewhere(): boolean {
    if (!inModelCall()) return false
    try {
      return this.#delegated?.() === true
    } catch (err) {
      // not this layer's job is the safe answer, but going quiet would turn
      // "the card says everything was passed through" into an unexplained
      // state (docs/adr/0043). Said as its own fault: the list is fine, the
      // answer to who masks this process is not.
      if (!this.#delegatedWarned) {
        this.#delegatedWarned = true
        try {
          this.#logger?.warn(`dsh-privacy-gateway: could not tell whether the other half masks this process (${errorName(err)}); requests are not affected`)
        } catch {
          // a logger that throws must not keep a request from going
        }
      }
      return false
    }
  }

  override close(): Promise<void>
  override close(callback: () => void): void
  override close(callback?: () => void): Promise<void> | void {
    // the downstream dispatchers belong to whoever installed them
    if (callback) {
      queueMicrotask(callback)
      return
    }
    return Promise.resolve()
  }

  override destroy(): Promise<void>
  override destroy(err: Error | null): Promise<void>
  override destroy(callback: () => void): void
  override destroy(err: Error | null, callback: () => void): void
  override destroy(a?: Error | null | (() => void), b?: () => void): Promise<void> | void {
    const callback = typeof a === 'function' ? a : b
    if (callback) {
      queueMicrotask(callback)
      return
    }
    return Promise.resolve()
  }

  /** Whether `opts` names a host `excludeHosts` lets by (docs/adr/0018). */
  #excluded(opts: Options): boolean {
    if (this.#excludeHosts.length === 0) return false
    const t = targetHost(opts)
    return t !== undefined && (this.#excludeHosts.includes(t.host) || this.#excludeHosts.includes(t.hostname))
  }

  /** Whether `opts` goes on as it is whatever it holds: skip says so (enabled off, an excluded provider, a session with masking off), or its host is in excludeHosts. */
  #passes(opts: Options): boolean {
    return this.#skip?.() === true || this.#excluded(opts)
  }

  /** Says once per provider that requests of it go out unmasked, for a provider excludeProviders lets by (docs/adr/0034). */
  #noteUnmasked(): void {
    const provider = bypassedProvider()
    if (provider === undefined) return
    // by id, in any case: the exclusion itself ignores case, so two spellings of one id are one provider
    const id = provider.toLowerCase()
    if (this.#announceExcluded !== undefined) {
      if (!this.#announceExcluded(provider)) return
    } else {
      if (this.#warnedProviders.has(id)) return
      if (this.#warnedProviders.size >= 32) this.#warnedProviders.clear()
      this.#warnedProviders.add(id)
    }
    // quoted: the id comes from the configuration, and a line break in it would forge a log line
    this.#logger?.warn(`dsh-privacy-gateway: requests of provider ${JSON.stringify(provider)} go out unmasked (excludeProviders); this is said once for that provider`)
  }

  /** Whether `opts` would be read and masked but for a bypass: a POST of a JSON body, not a tunnel. */
  #maskable(opts: Options): boolean {
    if (String(opts.method).toUpperCase() !== 'POST' || isTunnel(opts) || !isReadableBody(opts.body)) return false
    const type = headerValue(opts.headers, 'content-type')
    if (type !== undefined && !type.toLowerCase().includes('json')) return false
    return true
  }

  /**
   * Counts one request on its way out for the card's outbound list
   * (docs/adr/0043). Nothing here may change what the request does: one that
   * cannot be noted still goes.
   */
  #noteOutbound(opts: Options): OutboundEntry | undefined {
    const tracker = this.#outbound
    if (tracker === undefined) return undefined
    try {
      const target = connectTarget(opts) ?? targetHost(opts)
      if (target === undefined) return undefined
      const declared = Number.parseInt(headerValue(opts.headers, 'content-length') ?? '', 10)
      const entry = tracker.begin({
        host: target.host,
        method: String(opts.method ?? ''),
        path: String(opts.path ?? ''),
        bytes: Number.isSafeInteger(declared) && declared > 0 ? declared : 0,
      })
      // The list is an observer: a failure inside it may neither keep a request
      // from going nor reach the caller as an error (docs/adr/0043).
      return {
        verdict: (value) => {
          try {
            entry.verdict(value)
          } catch (err) {
            this.#noteOutboundFailed(err)
          }
        },
      }
    } catch (err) {
      this.#noteOutboundFailed(err)
      return undefined
    }
  }

  /** Says once that the outbound list is not working, so a broken observation is not a silent one. */
  #noteOutboundFailed(err: unknown): void {
    if (this.#outboundWarned) return
    this.#outboundWarned = true
    try {
      this.#logger?.warn(`dsh-privacy-gateway: the outbound list failed (${errorName(err)}); requests are not affected`)
    } catch {
      // a logger that throws must not keep a request from going either
    }
  }

  /**
   * Reads, masks and sends one candidate request. Whatever fails before the
   * request is handed on fails it instead (docs/adr/0005): nothing here may
   * reject, and nothing it reports quotes the body.
   */
  async #intercept(opts: Options, handler: Handler, out: OutboundEntry | undefined): Promise<void> {
    // Nothing below may leave a request hanging: this is called with `void`, so a
    // rejection here would be an unhandled one and the caller would wait for a
    // reply that never comes (docs/adr/0005).
    try {
      await this.#interceptOne(opts, handler, out)
    } catch (err) {
      out?.verdict('refused')
      failRequest(handler, err instanceof Error ? err : new Error(String(err)))
    }
  }

  async #interceptOne(opts: Options, handler: Handler, out: OutboundEntry | undefined): Promise<void> {
    const buffered = new BufferedRequest(handler, opts.body)
    handler = buffered.handler
    let exchange: Exchange | null = null
    let finished = false
    const finish = (partial = false): void => {
      if (finished) return
      finished = true
      try {
        exchange?.finish(partial)
      } catch (err) {
        // Recording is best-effort; it cannot prevent a transport terminal callback.
        try { this.#logger?.warn(`dsh-privacy-gateway: exchange recording failed (${errorName(err)})`) } catch {}
      }
    }
    let next: Options
    let to: Dispatcher
    try {
      let raw: Buffer
      try {
        raw = await buffered.read(this.#maxBodyBytes)
        if (buffered.controller.aborted) {
          // the caller took the request back before it was read: nothing went out
          out?.verdict('refused')
          return
        }
      } catch (err) {
        if (err instanceof BodyTooLarge) {
          // A body past the size this process holds is not sent: the cap is part
          // of the same rule as a body it cannot read (docs/adr/0005, 0044).
          this.#logger?.warn(`dsh-privacy-gateway: request body is past the ${err.limit}-byte limit, request not sent`)
          out?.verdict('refused')
          failRequest(handler, new PrivacyGatewayError('the request body is past the size this gateway holds, request not sent'))
          return
        }
        // the caller's own body stream failed: its error goes back to it, and nothing is sent
        out?.verdict('refused')
        failRequest(handler, err instanceof Error ? err : new Error(String(err)))
        return
      }
      // a compressed body (Codex sends zstd) is masked as the text it holds and goes on as that text (docs/adr/0025)
      const codings = codingsOf(headerValue(opts.headers, 'content-encoding'))
      let plain = raw
      if (codings.length > 0) {
        try {
          plain = decodeBody(raw, codings, this.#maxBodyBytes)
        } catch (err) {
          if (err instanceof BodyTooLarge) {
            this.#logger?.warn(`dsh-privacy-gateway: request body decodes past the ${err.limit}-byte limit, request not sent`)
            out?.verdict('refused')
            failRequest(handler, new PrivacyGatewayError('the request body is past the size this gateway holds, request not sent'))
            return
          }
          const what = err instanceof UnknownCoding ? err.message : `a body that is not ${codings.join(', ')}-encoded as it says`
          this.#logger?.warn(`dsh-privacy-gateway: ${what}, request not sent`)
          out?.verdict('refused')
          failRequest(handler, new PrivacyGatewayError(`${what}, request not sent`))
          return
        }
      }
      let text: string | undefined
      try {
        text = utf8.decode(plain)
      } catch {
        text = undefined
      }
      if (text === undefined && headerValue(opts.headers, 'content-type') !== undefined) {
        // a candidate's content type is JSON, and JSON is UTF-8 (RFC 8259): one that is not cannot
        // be read, so it is not sent unread; with no content type it is no model request
        this.#logger?.warn('dsh-privacy-gateway: a JSON request body is not UTF-8, request not sent')
        out?.verdict('refused')
        failRequest(handler, new PrivacyGatewayError('the JSON request body is not UTF-8, request not sent'))
        return
      }
      if (text !== undefined) {
        try {
          exchange = this.#engine.maskRequest(text, { ...requestInfo(opts), layer: 'dispatcher' })
        } catch (err) {
          if (err instanceof RequestBlocked) {
            // the message names each value by its kind, head and length only (docs/adr/0019)
            this.#logger?.warn(`dsh-privacy-gateway: ${err.message}`)
            out?.verdict('refused')
            failRequest(handler, new PrivacyGatewayError(err.message, undefined, 'DSH_PRIVACY_GATEWAY_BLOCKED'))
            return
          }
          throw err
        }
      }
      // nothing changed: the body goes as it came, coding and all
      const changed = exchange !== null && exchange.text !== text
      const body = changed ? Buffer.from((exchange as Exchange).text, 'utf8') : raw
      const set: Record<string, string | null> = { 'content-length': String(body.length) }
      if (changed && codings.length > 0) set['content-encoding'] = null
      // a reply with placeholders in it is restored as it comes: it is asked for unencoded.
      // Nothing is restored with the log restore switch off (docs/adr/0003), so then the reply
      // may come compressed and goes on that way (docs/adr/0025). `restoring()` answers for this
      // request as it went out, so the reply is handled as its own request header said
      if (exchange !== null && exchange.restoring()) set['accept-encoding'] = 'identity'
      const headers = editHeaders(opts.headers, set, ['accept-encoding'])
      to = this.downstream()
      next = { ...opts, body, headers, [kHop]: to } as Options
    } catch (err) {
      finish()
      this.#logger?.warn(`dsh-privacy-gateway: masking failed (${errorName(err)}), request not sent`)
      out?.verdict('refused')
      failRequest(handler, new PrivacyGatewayError('masking failed, request not sent'))
      return
    }
    const h = exchange === null ? handler : new RestoringHandler(handler, exchange, this.#logger, buffered.controller, finish, this.#maxReplyBytes)
    if (exchange === null) buffered.controller.onAbort = (err) => h.onResponseError?.(buffered.controller, err)
    try {
      to.dispatch(next, buffered.bridge(h))
      // An exchange means this body was read as one this gateway masks; none
      // leaves it a body nothing here recognises. Said after the hand-off, so a
      // dispatch that throws is never reported as having gone out masked
      // (docs/adr/0043).
      if (exchange !== null) out?.verdict('masked')
    } catch (err) {
      finish()
      out?.verdict('refused')
      failRequest(handler, err instanceof Error ? err : new Error(String(err)))
    }
  }
}

// ---- install -------------------------------------------------------------------

/** Where undici 8 keeps the legacy (v1 handler API) global dispatcher, which Node's built-in fetch reads. */
const LEGACY_GLOBAL = Symbol.for('undici.globalDispatcher.1')

export interface GatewayInstallOptions extends MaskingDispatcherOptions {
  /** How often to check the gateway is still the global dispatcher; 0 turns the timer off. Default 1 s. */
  checkIntervalMs?: number
}

export interface InstalledGateway {
  readonly dispatcher: MaskingDispatcher
  /** Puts the gateway back on top if another dispatcher replaced it; true when it had to. */
  check(): boolean
  /** Takes the gateway out: it passes everything through from then on, and, where it is global, its `handback()` is global again. */
  dispose(): void
}

/**
 * Chains the gateway in front of the current global dispatcher (docs/adr/0001).
 * A dispatcher installed after it (dsh-http-proxy's, for one) is noticed by
 * `check` and put downstream, so the user's proxy policy still applies.
 */
export function installGateway(engine: RedactionEngine, options: GatewayInstallOptions = {}): InstalledGateway {
  // The installer logs on the same rule as the gateway it installs: a log line
  // is never worth a request, and here the throw would land in a timer.
  const logger = options.logger === undefined ? undefined : quiet(options.logger)
  let downstream = unwrapDisposed(getGlobalDispatcher())
  if (isClosed(downstream)) {
    // A closed layer serves nothing, and the one a reload hands back is exactly
    // that: building the new gateway on it would keep every request failing
    // instead of restoring service (docs/adr/0012).
    logger?.warn('dsh-privacy-gateway: the global dispatcher was closed; installing on a fresh dispatcher instead')
    downstream = freshDispatcher()
  }
  const gateway = new MaskingDispatcher(downstream, engine, options)
  const slots = globalThis as unknown as Record<symbol, unknown>
  let legacy: unknown
  let disposed = false
  const put = (): void => {
    setGlobalDispatcher(gateway)
    legacy = slots[LEGACY_GLOBAL]
  }
  put()

  const check = (): boolean => {
    if (disposed) return false
    const current = getGlobalDispatcher()
    const legacyNow = slots[LEGACY_GLOBAL]
    if (current === gateway && legacyNow === legacy) return false
    if (current !== gateway) gateway.adopt(unwrapDisposed(current))
    // set through an older undici: only the legacy slot moved
    else if (legacyNow instanceof Dispatcher || typeof (legacyNow as Dispatcher | undefined)?.dispatch === 'function') {
      gateway.adopt(unwrapDisposed(legacyNow as Dispatcher))
    }
    put()
    logger?.warn('dsh-privacy-gateway: another dispatcher replaced the gateway; chained it downstream and reinstalled')
    return true
  }

  // a request through the gateway checks first; the timer covers a gateway replaced
  // by one that sends it nothing, whose requests go unmasked until it runs
  gateway.heal = () => {
    if (getGlobalDispatcher() !== gateway) check()
  }

  const interval = options.checkIntervalMs ?? 1_000
  const timer = interval > 0 ? setInterval(check, interval) : undefined
  timer?.unref()

  return {
    dispatcher: gateway,
    check,
    dispose() {
      if (disposed) return
      // Restore the global slot before disabling protection. A failed handback remains retryable.
      if (getGlobalDispatcher() === gateway) setGlobalDispatcher(gateway.handback())
      disposed = true
      if (timer) clearInterval(timer)
      gateway.heal = undefined
      // A layer may still hold the gateway as its own previous dispatcher.
      gateway.bypass = true
    },
  }
}
