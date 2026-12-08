import type { Dispatcher } from 'undici'

import type { RedactionEngine } from '../engine.ts'
import { EGRESS_CODE, PrivacyGatewayError } from '../errors.ts'
import type { OutboundVerdict } from '../outbound.ts'
import { errorName, type GatewayLogger } from '../logger.ts'
import { codingsOf, decodeBody, isCodingFailure } from '../transport/coding.ts'
import { BodyTooLarge, BufferedRequest } from '../transport/request.ts'
import { connectTarget, requestInfo, targetHost } from '../transport/target.ts'
import { editHeaders, failRequest, headerValue } from '../transport/wire.ts'
import type { EgressTarget } from './host.ts'

type Options = Dispatcher.DispatchOptions
type Handler = Dispatcher.DispatchHandler

/**
 * The one-way path to a store this machine does not own (docs/adr/0042): which
 * requests it covers and what a body becomes on the way out. It reads, decodes
 * and masks one body; the dispatcher keeps the order of the checks, because
 * that order is the safety rule — a session or provider bypass must never hand
 * a memory service content this path would have masked.
 */

/** The egress path as one request reads it: one snapshot, so a body cannot be checked against two different settings. */
export interface EgressSnapshot {
  /** Whether the path is on at all: the master switch and `/privacy off`, never a session or provider bypass. */
  active: boolean
  /** Lower-case `host` or `host:port` entries whose bodies are masked one-way. */
  hosts: readonly string[]
  /** The most bytes one egress body may hold, while read and after decoding. */
  maxBytes: number
  /** What a body that is not one JSON value does. */
  nonJson: 'block' | 'pass'
}

/**
 * The egress path as the plugin hands it over. The configuration page edits its
 * fields without remounting the gateway, so it is read once per request: one
 * snapshot, not one read per field.
 */
export interface EgressOptions {
  snapshot: () => EgressSnapshot
}

/** What one egress decision covers: the host the request leaves for, and the settings it was judged by. */
export interface EgressTargetHit {
  host: string
  rules: EgressSnapshot
}

/** The parts of the gateway an egress decision needs. */
export interface EgressContext {
  engine: RedactionEngine
  options: EgressOptions | undefined
  logger?: GatewayLogger
  /** The dispatcher under this gateway, which the masked body goes on to. */
  downstream: () => Dispatcher
  /** The symbol a dispatch carries, so a body that comes back never loops. */
  hop: symbol
}

export class EgressInterceptor {
  readonly #ctx: EgressContext
  /** Egress hosts a body that is not JSON was let through to: each said once. */
  readonly #warned = new Set<string>()

  constructor(ctx: EgressContext) {
    this.#ctx = ctx
  }

  /** The egress host `opts` leaves for, when the one-way path covers it and is on. */
  target(opts: Options): EgressTargetHit | undefined {
    const rules = this.#ctx.options?.snapshot()
    if (rules === undefined || !rules.active) return undefined
    const hosts = rules.hosts
    if (hosts.length === 0) return undefined
    // A CONNECT names its target in `path`; the origin is the proxy, and
    // matching that would let a tunnel past the store.
    const target: EgressTarget | undefined = connectTarget(opts) ?? targetHost(opts)
    if (target === undefined) return undefined
    return hosts.includes(target.host) || hosts.includes(target.hostname) ? { host: target.host, rules } : undefined
  }

  /**
   * Whether `opts` carries a body an egress host would receive. The method is
   * not consulted: a client that sends a body with `GET` still sends its
   * content to the store, and a body that is not there carries nothing out.
   */
  carries(opts: Options): boolean {
    return opts.body != null
  }

  /**
   * Reads, masks and sends one egress request. The body is buffered only up to
   * the configured size, and the reply is passed on as it comes: nothing here
   * is ever restored, because what went out is a marker the restorer does not
   * know. Whatever fails before dispatch fails the request instead, and no
   * error or log line quotes the body. The outcome comes back for the outbound
   * list, which must not report a body this path refused as one it masked
   * (docs/adr/0043).
   */
  async intercept(opts: Options, handler: Handler, hit: EgressTargetHit): Promise<OutboundVerdict> {
    const { host, rules } = hit
    const limit = Math.max(1, Math.floor(rules.maxBytes))
    const buffered = new BufferedRequest(handler, opts.body)
    handler = buffered.handler
    const codings = codingsOf(headerValue(opts.headers, 'content-encoding'))
    let raw: Buffer
    let plain: Buffer
    try {
      raw = await buffered.read(limit)
      if (buffered.controller.aborted) return 'refused'
      plain = codings.length > 0 ? decodeBody(raw, codings, limit) : raw
    } catch (err) {
      if (err instanceof BodyTooLarge) this.#reject(handler, host, `past the ${limit}-byte limit`)
      else if (isCodingFailure(err)) this.#reject(handler, host, 'in a content-coding this gateway cannot read')
      else if (err instanceof TypeError) this.#reject(handler, host, 'in a body this gateway cannot read')
      // the caller's own body stream failed: its error goes back to it, and nothing is sent
      else failRequest(handler, err instanceof Error ? err : new Error(String(err)))
      return 'refused'
    }
    // nothing to mask and nothing that could leak
    if (plain.length === 0) {
      return this.#send(opts, buffered, handler, raw, false, 'passed')
    }
    let text: string
    try {
      text = utf8.decode(plain)
    } catch {
      return this.#unreadable(opts, buffered, host, 'not UTF-8', raw, rules)
    }
    const mask = this.#ctx.engine.maskEgress
    if (mask === undefined) {
      // no engine half knows how to mask this: an unmasked body is the one
      // outcome the path does not have, whatever egressNonJson says
      this.#ctx.logger?.warn(`dsh-privacy-gateway: egress masking is unavailable to ${host}, request not sent`)
      failRequest(buffered.handler, new PrivacyGatewayError('egress masking is unavailable, request not sent', undefined, EGRESS_CODE))
      return 'refused'
    }
    let result
    try {
      result = mask.call(this.#ctx.engine, text, { ...requestInfo(opts), layer: 'dispatcher' })
    } catch (err) {
      this.#ctx.logger?.warn(`dsh-privacy-gateway: egress masking failed (${errorName(err)}), request not sent`)
      failRequest(handler, new PrivacyGatewayError('egress masking failed, request not sent', undefined, EGRESS_CODE))
      return 'refused'
    }
    if (result === null) {
      return this.#unreadable(opts, buffered, host, 'not JSON', raw, rules)
    }
    const changed = result.text !== text
    // a body this gateway decoded goes on as the text it holds, as on the model path
    const body = changed || codings.length > 0 ? Buffer.from(result.text, 'utf8') : (raw as Buffer)
    return this.#send(opts, buffered, handler, body, codings.length > 0, 'egress')
  }

  /**
   * Fails one request bound for a store: nothing of it is sent, the caller gets
   * the code this path fails by, and the record says a body was kept here. The
   * message names the reason only, never the body (docs/adr/0008, 0042).
   */
  #reject(handler: Handler, host: string, why: string): OutboundVerdict {
    this.#ctx.logger?.warn(`dsh-privacy-gateway: an egress body to ${host} is ${why}, request not sent`)
    this.#ctx.engine.noteEgressRejected?.(host)
    failRequest(handler, new PrivacyGatewayError(`an egress body that is ${why} is not sent`, undefined, EGRESS_CODE))
    return 'refused'
  }

  /**
   * Sends one egress body on: `body` with its length, and its coding dropped
   * when what is being sent is the decoded text. A dispatcher that throws here
   * fails the request rather than leaving its caller waiting.
   */
  #send(opts: Options, buffered: BufferedRequest, handler: Handler, body: Buffer, dropEncoding: boolean, outcome: OutboundVerdict): OutboundVerdict {
    const set: Record<string, string | null> = { 'content-length': String(body.length) }
    if (dropEncoding) set['content-encoding'] = null
    const next = this.#ctx.downstream()
    try {
      // bridged: the original handler already saw this request start on the
      // buffering controller, and a second start would confuse its client
      next.dispatch({ ...opts, body, headers: editHeaders(opts.headers, set), [this.#ctx.hop]: next } as Options, buffered.bridge(handler))
      return outcome
    } catch (err) {
      failRequest(handler, err instanceof Error ? err : new Error(String(err)))
      return 'refused'
    }
  }

  /**
   * A body an egress host would receive that is not text this gateway can mask:
   * `block` keeps it here, `pass` sends it as it came and says so once for that
   * host. Masking nothing and sending it unmasked silently is the one outcome
   * this path does not have.
   */
  #unreadable(opts: Options, buffered: BufferedRequest, host: string, why: string, raw: Buffer, rules: EgressSnapshot): OutboundVerdict {
    if (rules.nonJson !== 'pass') return this.#reject(buffered.handler, host, why)
    if (!this.#warned.has(host)) {
      if (this.#warned.size >= 32) this.#warned.clear()
      this.#warned.add(host)
      this.#ctx.logger?.warn(`dsh-privacy-gateway: an egress body to ${host} is ${why} and went out unmasked (egressNonJson: pass)`)
    }
    // the bytes as they arrived, coding and all: what a store receives is
    // exactly what the caller wrote
    return this.#send(opts, buffered, buffered.handler, raw, false, 'passed')
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
