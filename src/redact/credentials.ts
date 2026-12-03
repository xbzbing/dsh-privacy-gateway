import { fieldWords, namedAt } from './checks.ts'

const NON_SECRET_KEYS = new Set(
  ('public pub address hash digest checksum fingerprint id ids sort cache lookup request trace nonce file path url uri name label header headers ' +
    'project repo repository tenant primary foreign order index partition group shard').split(' '),
)

/** An upper-case env key is credential context unless its words name public data or bookkeeping. */
export function upperCredentialAt(s: string, a: number, b: number): boolean {
  if (!namedAt(s, a, b)) return false
  // Only the word right before the KEY/PASS suffix names the value: PROJECT_KEY
  // is an identifier, PROJECT_API_KEY is still a credential.
  const subject = fieldWords(s, a).at(-2)
  return subject === undefined || !NON_SECRET_KEYS.has(subject)
}

/** A tunnel credential proves its narrow JSON shape; arbitrary base64 JSON is not a token. */
export function tunnelValue(value: string): boolean {
  if (value.length > 1024 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8')
    const body: unknown = JSON.parse(decoded)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return false
    const o = body as Record<string, unknown>
    if (typeof o.a !== 'string' || !/^[a-f0-9]{32}$/i.test(o.a)) return false
    if (typeof o.t !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(o.t)) return false
    if (typeof o.s !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(o.s)) return false
    const secret = Buffer.from(o.s, 'base64')
    return secret.length >= 8 && secret.toString('base64').replace(/=+$/, '') === o.s.replace(/=+$/, '')
  } catch (err) {
    if (err instanceof SyntaxError) return false
    throw err
  }
}
