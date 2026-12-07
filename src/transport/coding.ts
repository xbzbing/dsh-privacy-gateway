import zlib from 'node:zlib'

import { BodyTooLarge } from './request.ts'

// ---- content codings -----------------------------------------------------------

/** The content codings a body was encoded with, in the order they were applied; identity left out (docs/adr/0025). */
export function codingsOf(value: string | undefined): string[] {
  if (value === undefined) return []
  return value
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c !== '' && c !== 'identity')
}

/** A coding the gateway cannot take off a body: the request it is on is not sent. */
export class UnknownCoding extends Error {
  constructor(coding: string) {
    // a header value, not body text; cut and kept to token characters all the same
    super(`unsupported content-encoding ${coding.replace(/[^\w.+-]/g, '?').slice(0, 32)}`)
    this.name = 'UnknownCoding'
  }
}

/** Whether `err` came from taking a coding off a body, rather than from the caller's own stream. */
export function isCodingFailure(err: unknown): boolean {
  if (err instanceof UnknownCoding) return true
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' && code.startsWith('Z_')
}

type ZstdZlib = typeof zlib & { zstdDecompressSync?: (b: Buffer, options?: { maxOutputLength?: number }) => Buffer }

/** Takes one coding off `body`; throws when the coding is unknown or the body is not in it. */
function decodeOnce(body: Buffer, coding: string, maxBytes = Number.MAX_SAFE_INTEGER): Buffer {
  /** A decompressor told to stop at `maxBytes` reports the same overflow this way; make it ours. */
  const overflow = (err: unknown): boolean => err instanceof BodyTooLarge || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE')
  const capped = (out: Buffer): Buffer => {
    if (out.length > maxBytes) throw new BodyTooLarge(maxBytes)
    return out
  }
  // `maxOutputLength` stops inside zlib instead of after the whole output is
  // allocated: a small compressed body must not be able to balloon first
  // (docs/adr/0042).
  const options = Number.isFinite(maxBytes) ? { maxOutputLength: maxBytes } : undefined
  const run = (fn: () => Buffer): Buffer => {
    try {
      return capped(fn())
    } catch (err) {
      if (overflow(err)) throw new BodyTooLarge(maxBytes)
      throw err
    }
  }
  switch (coding) {
    case 'gzip':
    case 'x-gzip':
      return run(() => zlib.gunzipSync(body, options))
    case 'deflate':
      // "deflate" is meant to be zlib-wrapped; some clients send it raw
      try {
        return run(() => zlib.inflateSync(body, options))
      } catch (err) {
        // a body past its limit is not a body in the wrong wrapper: retrying it
        // raw would decompress it twice
        if (err instanceof BodyTooLarge) throw err
        return run(() => zlib.inflateRawSync(body, options))
      }
    case 'br':
      return run(() => zlib.brotliDecompressSync(body, options))
    case 'zstd': {
      const z = zlib as ZstdZlib
      if (typeof z.zstdDecompressSync !== 'function') throw new UnknownCoding(coding)
      return run(() => z.zstdDecompressSync(body, options))
    }
    default:
      throw new UnknownCoding(coding)
  }
}

/** `body` with every coding in `codings` taken off, the last applied first, and no step past `maxBytes`. */
export function decodeBody(body: Buffer, codings: readonly string[], maxBytes = Number.MAX_SAFE_INTEGER): Buffer {
  let out = body
  for (let i = codings.length - 1; i >= 0; i--) out = decodeOnce(out, codings[i] as string, maxBytes)
  return out
}
