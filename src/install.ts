import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici'

import { freshDispatcher, isClosed, MaskingDispatcher, quiet, unwrapDisposed, type GatewayInstallOptions } from './dispatcher.ts'
import type { RedactionEngine } from './engine.ts'

/** Where undici 8 keeps the legacy (v1 handler API) global dispatcher, which Node's built-in fetch reads. */
const LEGACY_GLOBAL = Symbol.for('undici.globalDispatcher.1')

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
