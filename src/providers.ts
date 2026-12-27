import { AsyncLocalStorage } from 'node:async_hooks'

import type { Intercept } from './config.ts'

/**
 * Providers whose requests go on unmasked (config excludeProviders,
 * docs/adr/0018). The gateway sits on undici's global dispatcher and sees an
 * HTTP request, not the provider that sends it; the provider is known one
 * layer up, on `llm/stream`. That listener runs the provider's stream in an
 * async context that names it, and the dispatcher asks the context when the
 * request reaches it: the adapter's fetch is started inside it, and the
 * context goes with every promise from there.
 *
 * One shape or the other, never both: a stream is either an excluded
 * provider's (let by) or a model call's (masked, docs/adr/0032). The union
 * makes a context that is both impossible, which a `provider?: string` plus a
 * flag would allow (docs/adr/0018 records what `provider: ''` once cost).
 */
export type CallContext =
  /** A stream of `provider`, which `excluded` names: its requests go as they are. */
  | { kind: 'excluded'; provider: string; session?: string }
  /**
   * A model call's stream. Every `llm/stream` runs in one, even one the host
   * named no session for: the gateway refuses an upgrade only inside one, and
   * an upgrade opened outside any call is a plugin's own connection
   * (docs/adr/0032). It says which call this is, not that masking is on: an
   * explicit bypass still lets the call by, and the dispatcher asks that first.
   */
  | { kind: 'masked'; session?: string; intercept: Intercept }

const current = new AsyncLocalStorage<CallContext | undefined>()

/**
 * The excluded provider whose stream the caller runs in, if any. A context
 * that is a model call names none: an empty or absent provider is never a
 * bypass.
 */
export function bypassedProvider(): string | undefined {
  const store = current.getStore()
  return store?.kind === 'excluded' && store.provider !== '' ? store.provider : undefined
}

/** The session the request being started belongs to, when it is one the host named (docs/adr/0020). */
export function currentSession(): string | undefined {
  return current.getStore()?.session
}

/**
 * Whether the current async context is a model call (docs/adr/0032). An
 * upgrade inside one is the provider's transport and is refused; one a plugin
 * opens outside any call is its own connection and was let through. It answers
 * "is this call", not "is masking on": a call an explicit bypass lets by is
 * still one, and the dispatcher asks the bypass first.
 */
export function inModelCall(): boolean {
  return current.getStore()?.kind === 'masked'
}

/** The half that took responsibility when this model call started. */
export function maskingIntercept(): Intercept | undefined {
  const store = current.getStore()
  return store?.kind === 'masked' ? store.intercept : undefined
}

/** `open`'s stream, with each step it takes (the request it starts, every chunk it reads) run in the context of `provider`. */
export function bypassing<T>(provider: string, open: () => AsyncIterable<T>, session?: string): AsyncIterable<T> {
  return within((f) => current.run({ kind: 'excluded', provider, ...(session ? { session } : {}) }, f), open)
}

/**
 * `open`'s stream as a model call: it leaves any excluded provider's context
 * (a nested call to a provider that is masked is masked) and marks the stream
 * as a call, so the gateway can refuse an upgrade the call opens
 * (docs/adr/0032) and still name the session in its records.
 */
export function asModelCall<T>(open: () => AsyncIterable<T>, session?: string, intercept: Intercept = 'dispatcher'): AsyncIterable<T> {
  return within((f) => current.run({ kind: 'masked', intercept, ...(session ? { session } : {}) }, f), open)
}

/**
 * What the `llm/stream` listener hands on for a call to `provider`: the stream
 * carries the provider (so an excluded one goes unmasked) and the session (so
 * its records say where the call came from).
 */
export function routeStream<T>(provider: unknown, excluded: readonly string[], next: () => AsyncIterable<T>, sessionId?: unknown, intercept: Intercept = 'dispatcher'): AsyncIterable<T> {
  const session = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
  if (isExcluded(provider, excluded)) return bypassing(provider, next, session)
  // a call is marked even without a session: the gateway can then tell a model call's upgrade
  // (refused, docs/adr/0025) from one a plugin opens for itself (docs/adr/0032). Codex names no
  // session, and the short circuit this replaced left its WebSocket looking like no call at all.
  return asModelCall(next, session, intercept)
}

function within<T>(run: <R>(f: () => R) => R, open: () => AsyncIterable<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const it = run(() => open()[Symbol.asyncIterator]())
      return {
        next: (...args) => run(() => it.next(...args)),
        return: (value) => run(() => (it.return ? it.return(value) : Promise.resolve({ done: true as const, value: value as T }))),
        throw: (err) => run(() => (it.throw ? it.throw(err) : Promise.reject(err))),
      }
    },
  }
}

/**
 * The one place that decides whether an excluded provider is reported now: both
 * halves ask the same announcer, so a provider is named once for the process
 * even when the request passes one half's listener and the other half's
 * dispatcher (docs/adr/0018). A set of the last 32 keeps it from growing.
 */
export function excludedAnnouncer(): (provider: string) => boolean {
  const said = new Set<string>()
  return (provider: string): boolean => {
    const id = provider.toLowerCase()
    if (said.has(id)) return false
    if (said.size >= 32) said.clear()
    said.add(id)
    return true
  }
}

/** Whether `provider` (an id such as deepseek) is one of `excluded`: by id, in any case. */
export function isExcluded(provider: unknown, excluded: readonly string[]): provider is string {
  if (typeof provider !== 'string' || provider === '' || excluded.length === 0) return false
  const p = provider.toLowerCase()
  return excluded.some((e) => e.toLowerCase() === p)
}

/**
 * Which half masks a model request right now, or that nothing does (docs/adr/0040).
 *
 * One answer, read everywhere: `skip`, the outbound list's "the other half
 * masked this", the egress path's master switch and `/privacy status` are the
 * same question asked in four places, and they were written as opposite
 * polarities of the same condition. A new bypass added to one of them and not
 * the others is how a request goes out unmasked while every setting says it is
 * masked (`provider: ''` was that bug once, docs/adr/0018).
 */
export type MaskingOwner = Intercept | 'off'

export interface OwnerSources {
  /**
   * The two settings the answer is made of, read in one call: reading them one
   * at a time can pair the "on" of one configuration with the layer of the next,
   * which is the disagreement this function exists to remove.
   */
  now: () => { enabled: boolean; intercept: Intercept }
}

/** Which half owns the model path, or that nothing does. */
export function maskingOwner(sources: OwnerSources): () => MaskingOwner {
  return () => {
    const { enabled, intercept } = sources.now()
    return enabled ? intercept : 'off'
  }
}

export interface SkipSources {
  /** Which half masks a model request now: the dispatcher lets by everything another half owns. */
  owner: () => MaskingOwner
  /** Whether the user turned masking off for `session` (docs/adr/0023); never for an absent one. */
  sessionOff: (session: string | undefined) => boolean
}

/**
 * The dispatcher's `skip`: true only for a request one of the explicit
 * bypasses names, masking turned off, a stream of an excluded provider
 * (docs/adr/0018), or a session with masking off. An empty or absent provider
 * or session is never one of them.
 */
export function makeSkip(sources: SkipSources): () => boolean {
  return () => {
    const owner = sources.owner()
    if (owner === 'off' || bypassedProvider() !== undefined || sources.sessionOff(currentSession())) return true
    return (maskingIntercept() ?? owner) !== 'dispatcher'
  }
}
