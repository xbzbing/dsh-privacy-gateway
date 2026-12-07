/**
 * The one spelling of a host both sides of the egress path compare
 * (docs/adr/0042).
 *
 * A configuration entry and the host a request actually goes to arrive in
 * different shapes: one is typed or pasted, the other comes from `URL`. The
 * URL carries the punycode of an international name, compresses a long IPv6
 * address, drops a default port and normalises a port's leading zeroes, while
 * a typed entry carries none of that and may keep a trailing dot. Comparing
 * the two as they came would make a target that is configured but spelled a
 * little differently silently unmasked, which is the one failure this path must
 * not have.
 *
 * So both are read through `URL` here, and only the host that comes out is
 * compared. A trailing dot is dropped because `store.example.` and
 * `store.example` are the same target to every resolver; `80` and `443` go too,
 * the way a URL omits them, so `https://store.example` and
 * `store.example:443` name one target.
 */

/** A host the egress path compares: the way a request names it, and its name alone. */
export interface EgressTarget {
  /** `hostname`, plus `:port` where the target names one that is not 80 or 443. */
  host: string
  /** The name alone, so a bare entry covers every port of that host. */
  hostname: string
}

/** The one host `raw` names, or `undefined` where it names none. */
export function canonicalHost(raw: string): EgressTarget | undefined {
  let text = raw.trim().toLowerCase()
  if (text === '') return undefined
  // a bare entry is read as a plain http target: nothing here needs the scheme,
  // only the host and port it decides
  if (!text.includes('://')) text = `http://${text}`
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  const hostname = url.hostname.replace(/\.+$/, '')
  if (hostname === '') return undefined
  const port = url.port === '80' || url.port === '443' ? '' : url.port
  return { host: port === '' ? hostname : `${hostname}:${port}`, hostname }
}

/**
 * One `egressHosts` entry as the dispatcher compares it, `''` where nothing is
 * left of it. A pasted URL keeps only its host: scheme, credentials, path,
 * query and a default port name nothing a request goes to.
 */
export function normalizeEgressHost(raw: string): string {
  return canonicalHost(raw)?.host ?? ''
}

/**
 * The entries `raw` holds: a paste of several lines or a comma-separated list
 * is several targets, not one that nothing ever matches.
 */
export function splitEgressHosts(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
}
