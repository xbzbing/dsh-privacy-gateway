import { errorName, type GatewayLogger } from './logger.ts'

/**
 * A read that is allowed to fail, and says so once.
 *
 * Several places fall back to a default when a value cannot be read: a volatile
 * configuration getter that throws, the locale preference, a session label. The
 * fallback is right — none of them is worth a request — but a silent one makes
 * "this was never set" and "this could not be read" look the same, and the second
 * is a bug someone has to find. Each name is reported once per process: a getter
 * that throws does it on every request, and the log is read by a person.
 */

const said = new Set<string>()
let logger: GatewayLogger | undefined

/** Where the reports go; the plugin sets it when it has a host logger. */
export function reportBestEffortTo(target: GatewayLogger | undefined): void {
  logger = target
}

/** `read()`, or `fallback` when it throws, with one line the first time a given `name` fails. */
export function bestEffort<T>(name: string, read: () => T, fallback: T): T {
  try {
    return read()
  } catch (err) {
    if (!said.has(name)) {
      said.add(name)
      try {
        logger?.warn(`dsh-privacy-gateway: could not read ${name} (${errorName(err)}); using the default`)
      } catch {
        // a logger that throws must not turn a fallback into a failure
      }
    }
    return fallback
  }
}
