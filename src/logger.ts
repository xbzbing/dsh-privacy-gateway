/** Where this gateway says what it did, or refused to do. */
export interface GatewayLogger {
  warn(...args: unknown[]): void
}

/**
 * The class name of `err`, for a log line: an error's message and stack may
 * quote the request body it came from, so they are never logged or passed on
 * (docs/adr/0005). A name that is not a plain identifier is just "Error".
 */
export function errorName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err
  return /^[A-Za-z_$][\w$]{0,63}$/.test(name) ? name : 'Error'
}
