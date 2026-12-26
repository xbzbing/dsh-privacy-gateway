import type { Dispatcher } from 'undici'

import { canonicalHost, type EgressTarget } from '../egress/host.ts'
import type { RequestInfo } from '../engine.ts'
import { currentSession } from '../providers.ts'
import { headerValue } from './wire.ts'

type Options = Dispatcher.DispatchOptions

/** The host a request names, read the one way the egress configuration reads one (docs/adr/0042). */
export function targetHost(opts: Options): EgressTarget | undefined {
  try {
    const path = typeof opts.path === 'string' ? opts.path : ''
    // An absolute request target is explicit proxy-style routing; its authority
    // is the destination even though undici opens the connection to `origin`.
    if (/^https?:\/\//i.test(path)) return canonicalHost(path)
    // Ordinary requests connect to `origin`. Resolving `path` against it would
    // let a path beginning with `//` name another host than the socket reaches.
    return opts.origin === undefined ? undefined : canonicalHost(String(opts.origin))
  } catch {
    return undefined
  }
}

/** The host a CONNECT tunnel asks for, which lives in `path` rather than in the origin (the proxy). */
export function connectTarget(opts: Options): EgressTarget | undefined {
  if (String(opts.method).toUpperCase() !== 'CONNECT') return undefined
  // read the same way as any other target: the brackets an IPv6 literal needs
  // stay on it, so it still matches the entry that names it
  return canonicalHost(String(opts.path ?? ''))
}

/** Headers a session id may come in (oc2dsh sends x-opencode-session). */
const SESSION_HEADERS = ['x-opencode-session', 'x-session-id', 'session_id']

/** What a record keeps about the request it names: its host, its path and the session it belongs to. */
export function requestInfo(opts: Options): RequestInfo {
  const t = targetHost(opts)
  let session: string | undefined
  for (const name of SESSION_HEADERS) {
    session = headerValue(opts.headers, name)
    if (session) break
  }
  // dsh's own calls carry no header (or an empty one): the `llm/stream` listener knows their session (docs/adr/0020)
  session ||= currentSession()
  let path = String(opts.path ?? '')
  try {
    path = new URL(path, 'http://x').pathname
  } catch {
    // as it came
  }
  return { host: t?.host ?? '', path, ...(session ? { session: session.slice(0, 128) } : {}) }
}

/** An upgrade (a WebSocket's handshake, undici's `upgrade()`) or a CONNECT tunnel: after it, the bytes go past the dispatcher. */
export function isTunnel(opts: Options): boolean {
  return Boolean(opts.upgrade) || String(opts.method).toUpperCase() === 'CONNECT'
}
