import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'

import type { Found } from './ids.ts'

/** Per-request cap on Ed25519 seed/public derivations: each is ~85µs of synchronous work. */
export interface CryptoBudget { left: number }

export const CRYPTO_BUDGET = 256

/** The longest private-key text that may be remembered for exact restoration. */
export const MAX_KEYPAIR_TEXT = 16384

/**
 * Wallet exports are secrets only when their format distinguishes them from
 * hashes, addresses and signatures. Unprefixed hex needs a nearby private-key
 * cue; checksummed exports and Ed25519 seed/public pairs prove their own kind.
 * The source spans stay in UTF-16 because the masking pipeline slices strings.
 */
export function cryptoSpans(text: string, budget?: CryptoBudget): Found[] {
  const found: Found[] = []
  const room: CryptoBudget = budget ?? { left: CRYPTO_BUDGET }
  // Maximal runs prevent retries at every suffix of an oversized encoded value.
  const tokens = /(?:ed25519:|(?:ed25519|secp256k1|secp256r1)-priv-0x|AGE-SECRET-KEY-1|secret-extended-key-(?:main|test)1)?[A-Za-z0-9]+/g
  // Every supported encoded export has an alphanumeric payload run of at least 51 characters.
  // Avoid allocating a match for every ordinary prose word when no such candidate exists.
  if (encodedRun(text)) {
    for (const match of text.matchAll(tokens)) {
      const start = match.index
      const value = match[0]
      const end = start + value.length
      if (value.length < 51 || value.length > 310 || word(text[start - 1]) || word(text[end])) continue
      if (walletToken(text, start, value, room)) found.push({ start, end, kind: 'PRIVATE_KEY', by: 'rule' })
    }
  }
  for (let start = text.indexOf('['); start >= 0; start = text.indexOf('[', start + 1)) {
    // The wire's JSON membership is decided once in `inStrings`; this scanner
    // only reports where a complete keypair array starts and ends.
    const pair = keypairArray(text, start, room)
    if (!pair) continue
    found.push({ start, end: pair.end, kind: 'PRIVATE_KEY', by: 'rule' })
    start = pair.end - 1
  }
  return found.sort((a, b) => a.start - b.start || a.end - b.end)
}

/** One byte-class scan avoids retrying a fixed-length regex at every character of ordinary prose. */
function encodedRun(text: string): boolean {
  let run = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      if (++run >= 51) return true
    } else run = 0
  }
  return false
}

/**
 * A generic secret rule can find a wallet's public derivative through its
 * private-key label. Exclude only a complete hex value whose adjacent subject
 * explicitly names both a private key and a public derivative; unrelated
 * password hashes, known values and user words remain the caller's concern.
 */
export function publicWalletHex(text: string, start: number, end: number): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || end - start < 58 || end - start > 66) return false
  if (word(text[start - 1]) || word(text[end]) || !WALLET_HEX.test(text.slice(start, end))) return false
  const subject = walletSubject(text, start)
  return PRIVATE_WALLET_CUE.test(subject) && PUBLIC_WALLET_CUE.test(subject)
}

const word = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c)
const WALLET_HEX = /^(?:0x[0-9a-f]{56,64}|[0-9a-f]{64})$/i
const SECP256K1_ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')
const SECP256R1_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')

function scalar(bytes: Buffer, order = SECP256K1_ORDER): boolean {
  if (bytes.length !== 32) return false
  const n = BigInt('0x' + bytes.toString('hex'))
  return n > 0n && n < order
}

function walletToken(text: string, start: number, value: string, room: CryptoBudget): boolean {
  if (/^(?:ed25519|secp256k1|secp256r1)-priv-0x[0-9a-fA-F]{64}$/.test(value)) {
    // AIP-80 prefixes identify a private seed or scalar, not a public key.
    return value.startsWith('ed25519') || scalar(Buffer.from(value.slice(-64), 'hex'),
      value.startsWith('secp256r1') ? SECP256R1_ORDER : SECP256K1_ORDER)
  }
  const lower = value.toLowerCase()
  if (lower.startsWith('suiprivkey1')) {
    const bytes = bech32(value, 'suiprivkey', 33)
    return bytes.length === 33 && (bytes[0] === 0 ||
      bytes[0] === 1 && scalar(bytes.subarray(1)) || bytes[0] === 2 && scalar(bytes.subarray(1), SECP256R1_ORDER))
  }
  if (lower.startsWith('nsec1')) return scalar(bech32(value, 'nsec', 32))
  if (value.startsWith('AGE-SECRET-KEY-1')) return bech32(value, 'age-secret-key-', 32).length === 32
  if (value.startsWith('secret-extended-key-')) return sapling(value)
  if (/^S[A-Z2-7]{55}$/.test(value)) return stellar(value)
  if (WALLET_HEX.test(value)) {
    // Explicit private context still applies to weak scalars and public examples;
    // entropy cannot prove that a usable private key has no wallet behind it.
    const hex = value.replace(/^0x/i, '')
    return scalar(Buffer.from(hex.padStart(64, '0'), 'hex')) && privateContext(text, start)
  }
  if (value.startsWith('ed25519:')) return seedAndPublic(base58(value.slice(8)), room)
  if (/^[xyztuvYZUV]prv/.test(value)) return bip32(value)
  if (value.length === 51 || value.length === 52) return wif(value)
  if (value.length >= 64 && value.length <= 88) return seedAndPublic(base58(value), room)
  return false
}

function walletSubject(text: string, start: number): string {
  const raw = text.slice(Math.max(0, start - 64), start).split(/[\r\n]/).at(-1)!
  // A key may be the first element of a JSON array: the bracket and quote
  // belong to the container, not to the subject that names the value.
  const subject = raw.replace(/\[\s*["'`“‘「『]?\s*$/, '')
  // Operators can name a hash or public derivative before their private-key
  // argument. Check the complete adjacent subject, but not an earlier field
  // separated by statement punctuation or a JSON container boundary.
  let boundary = -1
  let parentheses = 0
  for (let i = subject.length - 1; i >= 0; i--) {
    const c = subject[i]!
    if (c === ')') parentheses++
    else if (c === '(') parentheses = Math.max(0, parentheses - 1)
    else if (parentheses === 0 && ',;{}[]'.includes(c)) { boundary = i; break }
  }
  // Identifier separators and case transitions expose whole words without
  // mistaking a vendor name such as HashiCorp for a hash operator.
  return subject.slice(boundary + 1).replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()
}

const PRIVATE_WALLET_CUE = /(?:\b(?:private|priv)(?: ?key)?\b|\b(?:signing|signer|deployer)\b|\bnew\s+(?:\w+\.)?wallet\s*\(|私钥|私鑰)/
const PUBLIC_WALLET_CUE = /\b(?:public|pub|hash|sha\d*|digest|checksum|fingerprint|address|addr|tx|transaction|id)\b/

const cuedSubject = (subject: string): boolean => PRIVATE_WALLET_CUE.test(subject) && !PUBLIC_WALLET_CUE.test(subject)

function privateContext(text: string, start: number): boolean {
  if (cuedSubject(walletSubject(text, start))) return true
  // YAML and wrapped assignments put the value on the line after the name;
  // a blank line in between means a new paragraph, not the same field.
  const lines = text.slice(Math.max(0, start - 512), start).split(/\r?\n/)
  if (lines.length < 2 || lines[lines.length - 1]!.trim() !== '') return false
  const previous = lines[lines.length - 2]!
  // Only an assignment continues onto the next line; a bare cue word above
  // ("signer") does not name the value below it.
  if (previous.trim() === '' || !/[:=]\s*$/.test(previous)) return false
  return cuedSubject(walletSubject(previous + ' ', previous.length))
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function base58(value: string): Buffer {
  if (value.length < 51 || value.length > 111) return Buffer.alloc(0)
  let n = 0n
  for (const c of value) {
    const digit = BASE58.indexOf(c)
    if (digit < 0) return Buffer.alloc(0)
    n = n * 58n + BigInt(digit)
  }
  let zeros = 0
  while (value[zeros] === '1') zeros++
  const hex = n.toString(16)
  const bytes = n === 0n ? Buffer.alloc(0) : Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex')
  return Buffer.concat([Buffer.alloc(zeros), bytes])
}

function base58check(value: string): Buffer {
  const bytes = base58(value)
  if (bytes.length < 5) return Buffer.alloc(0)
  const payload = bytes.subarray(0, -4)
  const first = createHash('sha256').update(payload).digest()
  const checksum = createHash('sha256').update(first).digest().subarray(0, 4)
  return checksum.equals(bytes.subarray(-4)) ? payload : Buffer.alloc(0)
}

function wif(value: string): boolean {
  const payload = base58check(value)
  return (payload.length === 33 || payload.length === 34 && payload[33] === 1) &&
    (payload[0] === 0x80 || payload[0] === 0xef) && scalar(payload.subarray(1, 33))
}

// BIP-32 and SLIP-132 private versions, not their public counterparts.
const BIP32_VERSIONS = new Map([
  ['xprv', 0x0488ade4], ['yprv', 0x049d7878], ['zprv', 0x04b2430c],
  ['Yprv', 0x0295b005], ['Zprv', 0x02aa7a99], ['tprv', 0x04358394],
  ['uprv', 0x044a4e28], ['vprv', 0x045f18bc], ['Uprv', 0x024285b5], ['Vprv', 0x02575048],
])

function bip32(value: string): boolean {
  if (value.length !== 111) return false
  const payload = base58check(value)
  return payload.length === 78 && payload.readUInt32BE(0) === BIP32_VERSIONS.get(value.slice(0, 4)) &&
    payload[45] === 0 && scalar(payload.subarray(46)) &&
    (payload[4] !== 0 || payload.subarray(5, 13).every((b) => b === 0))
}

const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')

function seedAndPublic(bytes: Buffer, room?: CryptoBudget): boolean {
  if (bytes.length !== 64) return false
  if (room !== undefined) {
    if (room.left <= 0) return false
    room.left--
  }
  const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, bytes.subarray(0, 32)]), format: 'der', type: 'pkcs8' })
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' })
  return publicKey.subarray(-32).equals(bytes.subarray(32))
}

const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

function polymod(values: number[]): number {
  let checksum = 1
  for (const value of values) {
    const top = checksum >>> 25
    checksum = ((checksum & 0x1ffffff) << 5) ^ value
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) checksum ^= BECH32_GENERATORS[i]!
  }
  return checksum >>> 0
}

function fiveBitBytes(values: number[]): Buffer {
  let accumulator = 0
  let bits = 0
  const bytes: number[] = []
  for (const value of values) {
    if (value < 0 || value > 31) return Buffer.alloc(0)
    accumulator = (accumulator << 5) | value
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push(accumulator >>> bits)
      accumulator &= (1 << bits) - 1
    }
  }
  // Excess or nonzero padding would give the same bytes multiple encodings.
  return bits < 5 && accumulator === 0 ? Buffer.from(bytes) : Buffer.alloc(0)
}

function bech32(value: string, hrp: string, size: number): Buffer {
  if (value.length !== hrp.length + 1 + Math.ceil(size * 8 / 5) + 6) return Buffer.alloc(0)
  if (value !== value.toLowerCase() && value !== value.toUpperCase()) return Buffer.alloc(0)
  const lower = value.toLowerCase()
  if (!lower.startsWith(hrp + '1')) return Buffer.alloc(0)
  const words = [...lower.slice(hrp.length + 1)].map((c) => BECH32.indexOf(c))
  if (words.some((n) => n < 0)) return Buffer.alloc(0)
  const expanded = [...hrp].map((c) => c.charCodeAt(0) >>> 5).concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31))
  // These key formats use original Bech32, not the Bech32m witness variant.
  if (polymod(expanded.concat(words)) !== 1) return Buffer.alloc(0)
  const bytes = fiveBitBytes(words.slice(0, -6))
  return bytes.length === size ? bytes : Buffer.alloc(0)
}

function stellar(value: string): boolean {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bytes = fiveBitBytes([...value].map((c) => alphabet.indexOf(c)))
  if (bytes.length !== 35 || bytes[0] !== 18 << 3) return false
  let checksum = 0
  for (const byte of bytes.subarray(0, 33)) {
    checksum ^= byte << 8
    for (let i = 0; i < 8; i++) checksum = ((checksum << 1) ^ (checksum & 0x8000 ? 0x1021 : 0)) & 0xffff
  }
  return bytes.readUInt16LE(33) === checksum
}

const JUBJUB_ORDER = BigInt('0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7')

function sapling(value: string): boolean {
  const hrp = 'secret-extended-key-' + (value.startsWith('secret-extended-key-main1') ? 'main' : 'test')
  const bytes = bech32(value, hrp, 169)
  if (bytes.length !== 169 || bytes[0] === 0 && !bytes.subarray(1, 9).every((b) => b === 0)) return false
  const ask = Buffer.from(bytes.subarray(41, 73)).reverse()
  const nsk = Buffer.from(bytes.subarray(73, 105)).reverse()
  // ZIP-32's private HRP, checksum, layout and canonical scalars prove the
  // export kind. Node cannot prove Sapling's derived ivk is nonzero, so this
  // recognizes an export rather than certifying the wallet can spend funds.
  return scalar(ask, JUBJUB_ORDER) && (nsk.every((b) => b === 0) || scalar(nsk, JUBJUB_ORDER))
}

function keypairArray(text: string, start: number, room: CryptoBudget): { end: number } | undefined {
  // A fixed window bounds malformed arrays and unusually large whitespace runs.
  const limit = Math.min(text.length, start + MAX_KEYPAIR_TEXT)
  let i = start + 1
  const space = (): void => { while (i < limit && /[\t\r\n ]/.test(text[i]!)) i++ }
  const bytes = Buffer.alloc(64)
  for (let k = 0; k < 64; k++) {
    space()
    const from = i
    while (i < limit && i - from < 4 && /[0-9]/.test(text[i]!)) i++
    const value = text.slice(from, i)
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(value) || Number(value) > 255) return undefined
    bytes[k] = Number(value)
    space()
    if (i >= limit || text[i++] !== (k === 63 ? ']' : ',')) return undefined
  }
  return seedAndPublic(bytes, room) ? { end: i } : undefined
}
