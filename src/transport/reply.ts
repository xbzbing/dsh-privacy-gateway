import type { Dispatcher } from 'undici'

import type { Exchange } from '../engine.ts'
import { PrivacyGatewayError } from '../errors.ts'
import { errorName, type GatewayLogger } from '../logger.ts'
import { RestoreBufferExceeded } from '../redact/restore.ts'
import { codingsOf } from './coding.ts'
import { ReplyDecoder } from './decoder.ts'
import { MAX_REPLY_BYTES, ReplyTooLarge } from './limits.ts'
import type { RequestController } from './request.ts'

type Handler = Dispatcher.DispatchHandler
type Controller = Dispatcher.DispatchController
type IncomingHeaders = Parameters<NonNullable<Handler['onResponseStart']>>[2]

const utf8 = new TextDecoder('utf-8', { fatal: true })

// ---- reply ---------------------------------------------------------------------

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
export class RestoringHandler implements Handler {
  readonly #next: Handler
  readonly #exchange: Exchange
  readonly #finish: (partial?: boolean) => void
  readonly #logger: GatewayLogger | undefined
  /** The most bytes this reply may hold while it is kept (docs/adr/0044). */
  readonly #limit: number
  /**
   * Whether a wire callback of ours is on the stack: the cap and a downstream
   * callback can fail the reply from inside `onResponseData` or `#flush`, and
   * undici drops a terminal callback delivered that way (see `#fail`).
   */
  #inWireCallback = false
  /** The bytes the unterminated line in `#lines` holds, so the cap counts bytes rather than UTF-16 code units. */
  #lineBytes = 0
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

  constructor(next: Handler, exchange: Exchange, logger: GatewayLogger | undefined, controller: RequestController, finish: (partial?: boolean) => void, limit = MAX_REPLY_BYTES) {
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
          this.#limit,
        )
        if (this.#decoder === undefined) this.#logger?.warn(`dsh-privacy-gateway: reply is ${codings.join(', ')}-encoded, placeholders in it are not restored`)
      }
      if (codings.length === 0 || this.#decoder !== undefined) {
        this.#mode = kind
        if (kind === 'stream') this.#stream = this.#exchange.streamRestorer(this.#limit)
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
    this.#inWireCallback = true
    try {
      if (this.#mode === 'pass') {
        this.#next.onResponseData?.(this.#view ?? controller, chunk)
        return
      }
      if (this.#decoder) {
        if (!this.#decoder.write(chunk)) this.#controller.target?.pause()
      } else this.#plain(chunk)
    } finally {
      this.#inWireCallback = false
    }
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
        if (err instanceof RestoreBufferExceeded) {
          this.#fail(new ReplyTooLarge(this.#limit))
          return
        }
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
    if (chunk !== undefined) this.#lineBytes += chunk.length
    // One line is one JSON document; a reply that never ends a line must not
    // grow this buffer without bound. The budget is bytes, as the constant
    // says: a line of CJK takes three bytes a character, so counting UTF-16
    // code units would let it reach three times the stated cap (docs/adr/0044).
    if (this.#lineBytes > this.#limit) {
      this.#fail(new ReplyTooLarge(this.#limit))
      return ''
    }
    const cut = chunk === undefined ? l.buf.length : l.buf.lastIndexOf('\n') + 1
    if (cut === 0) return ''
    const ready = l.buf.slice(0, cut)
    l.buf = l.buf.slice(cut)
    this.#lineBytes = Buffer.byteLength(l.buf, 'utf8')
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
    this.#inWireCallback = true
    try {
      if (this.#decoder) this.#decoder.end()
      else this.#end()
    } finally {
      this.#inWireCallback = false
    }
  }

  #end(): void {
    if (this.#done || this.#ending) return
    if (this.#mode === 'stream') {
      try {
        this.#send(this.#stream?.end() ?? '')
      } catch (err) {
        if (err instanceof RestoreBufferExceeded) {
          this.#fail(new ReplyTooLarge(this.#limit))
          return
        }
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
    this.#lineBytes = 0
    this.#finish(true)
    const view = this.#view
    const tell = (): void => {
      try {
        view?.abort(err)
      } catch {
        // the connection is gone already
      }
      this.#next.onResponseError?.(view as Controller, err)
    }
    // A terminal callback delivered from inside one of our own wire callbacks is
    // re-entrant for undici: it drops it, and the body promise the caller is
    // awaiting then never settles — the reply hangs instead of failing (Node 24,
    // a reply past the cap). From there the terminal callbacks go out on the
    // next tick, after undici has unwound; everything after `#done` is
    // swallowed, so the caller is told exactly once, and never with a truncated
    // body that reads as a complete one. An abort or an error undici itself
    // reports stays synchronous: it is already terminal, and a caller that
    // aborts expects the error callback before its next statement
    // (docs/adr/0044).
    if (this.#inWireCallback) setImmediate(tell)
    else tell()
  }

  onResponseError(controller: Controller, err: Error): void {
    if (this.#done) return
    this.#done = true
    this.#decoder?.destroy()
    this.#output = []
    this.#chunks = []
    this.#held = 0
    this.#finish(true)
    this.#next.onResponseError?.(this.#view ?? controller, err)
  }
}
