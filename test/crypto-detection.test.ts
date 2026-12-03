import test from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { performance } from 'node:perf_hooks'

import { cryptoSpans, publicWalletHex } from '../src/redact/crypto.ts'

// These synthetic seeds are deterministic fixtures, never wallet credentials.
const seed = createHash('sha256').update('privacy-gateway-wallet-fixture').digest()
// Build the private key from its seed rather than a made-up JWK x field: newer
// Node releases verify that a JWK's x is the public key d derives.
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const fromSeed = (s: Buffer) => createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, s]), format: 'der', type: 'pkcs8' })
const privateKey = fromSeed(seed)
const publicBytes = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x!, 'base64url')
const keypair = Buffer.concat([seed, publicBytes])
const alphabet58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function encode58(bytes: Buffer): string {
  // Repeated byte-array division keeps the test encoder independent of BigInt decoding.
  const digits = [...bytes]
  let out = ''
  while (digits.some((n) => n !== 0)) {
    let carry = 0
    for (let i = 0; i < digits.length; i++) {
      const n = carry * 256 + digits[i]!
      digits[i] = Math.floor(n / 58)
      carry = n % 58
    }
    out = alphabet58[carry]! + out
  }
  for (const byte of bytes) {
    if (byte !== 0) break
    out = '1' + out
  }
  return out
}

function checked58(payload: Buffer): string {
  const hash = createHash('sha256').update(payload).digest()
  const checksum = createHash('sha256').update(hash).digest().subarray(0, 4)
  return encode58(Buffer.concat([payload, checksum]))
}

function exact(value: string, prefix = '🛡️ ', suffix = ' end'): void {
  const text = prefix + value + suffix
  const spans = cryptoSpans(text)
  assert.deepEqual(spans, [{ start: prefix.length, end: prefix.length + value.length, kind: 'PRIVATE_KEY', by: 'rule' }])
  assert.equal(text.slice(spans[0]!.start, spans[0]!.end), value)
}

test('EVM hex requires a nearby explicit private-key cue on the same line', () => {
  const hex = seed.toString('hex')
  for (const cue of ['private_key = ', 'PRIVATE_KEY=', 'EVM_PRIVATE_KEY=', 'myPrivateKey: ', '--private-key ', 'privateKey: ', 'signing_key: ', 'signer = ', 'deployer_pk=', 'new Wallet("', 'new ethers.Wallet("', '私钥：']) {
    exact('0x' + hex, '🛡️ ' + cue, cue.includes('Wallet') ? '")' : ' end')
    exact(hex, '🛡️ ' + cue, cue.includes('Wallet') ? '")' : ' end')
  }
  exact('0x' + hex.slice(8), 'private_key=')
  exact('0X' + hex.toUpperCase(), 'private_key=')
  exact(hex, 'signer\nprivate_key=')
  exact(hex, '{"private_key":"', '"}')
  for (const prefix of ['', 'wallet ', 'secret ', 'privacy ', 'privacy_key=', 'privileged=', 'signer\n', 'private_key hash=', 'privateKeyToPublic(', 'private_key address=', 'signer tx=', 'deployer digest=', 'private_key checksum=', 'private_key=' + ' '.repeat(65)]) {
    assert.deepEqual(cryptoSpans(prefix + '0x' + hex), [], prefix)
  }
  for (const prefix of ['hash_private_key=', 'public_signer=', '{"private_key":"unused","value":"', 'signer; value=', 'signer, value=']) {
    assert.deepEqual(cryptoSpans(prefix + hex), [], prefix)
  }
  for (const value of ['0x' + hex + '0', '0x' + hex.slice(10), '0x' + '0'.repeat(64), '0x' + 'f'.repeat(64)]) {
    assert.deepEqual(cryptoSpans('private_key=' + value), [], value)
  }
  for (const value of ['1'.repeat(64), '0123456789abcdef'.repeat(4), '0'.repeat(63) + '1']) {
    const curve = createECDH('secp256k1')
    curve.setPrivateKey(Buffer.from(value, 'hex'))
    assert.equal(curve.getPublicKey(undefined, 'compressed').length, 33)
    exact('0x' + value, 'private_key=')
    exact(value, 'private_key=')
  }
  for (const size of [56, 57, 58, 59, 60, 61, 62, 63, 64]) exact('0x' + hex.slice(0, size), 'private_key=')
})

test('a JSON array element and a next-line assignment still carry the cue', () => {
  const hex = '0x' + seed.toString('hex')
  exact(hex, '{"private_key":["', '"]}')
  exact(hex, 'private_key:\n  ')
  exact(hex, 'private_key =\n\t')
  assert.deepEqual(cryptoSpans('{"public_key":["' + hex + '"]}'), [])
  assert.deepEqual(cryptoSpans('private_key:\n\n  ' + hex), [])
})

test('the per-request derivation budget bounds expensive candidates', () => {
  const pairs = [0, 1, 2].map((i) => {
    const s = createHash('sha256').update('budget-' + i).digest()
    const pub = Buffer.from(createPublicKey(fromSeed(s)).export({ format: 'jwk' }).x!, 'base64url')
    return encode58(Buffer.concat([s, pub]))
  })
  const text = pairs.join(' ')
  assert.equal(cryptoSpans(text).length, 3)
  assert.equal(cryptoSpans(text, { left: 1 }).length, 1)
  assert.equal(cryptoSpans(text, { left: 0 }).length, 0)
})

test('EVM private cues do not override a public or hash subject before the cue', () => {
  const hex = '1'.repeat(64)
  for (const subject of [
    'hash of private key:',
    'sha256(private_key):',
    'sha256(account, private_key):',
    'hash({key: private_key}):',
    'public signer:',
    'public key derived from private key:',
    'address of private key:',
    'digest(private_key)=',
    'checksum of private key:',
    'pub of signer:',
    'transaction of deployer:',
    'fingerprint(privateKey)=',
  ]) {
    for (const value of ['0x' + hex, hex]) assert.deepEqual(cryptoSpans(subject + value), [], subject)
  }
  for (const prefix of [
    '{"public_key":"unused","private_key":"',
    '{"public_key":"' + seed.toString('hex') + '","private_key":"',
    'public_key=unused; private_key=',
    'public_key=unused, private_key=',
    'public key: unused\nprivate key:',
    'hash of private key: unused; private key:',
  ]) exact('0x' + hex, prefix, prefix.startsWith('{') ? '"}' : ' end')
})

test('publicWalletHex excludes only whole hex derivatives with an explicit private cue', () => {
  const hex = seed.toString('hex')
  for (const prefix of [
    'hash of private key:',
    'public key derived from private key:',
    'address of private key:',
    'PUBLIC_PRIVATE_KEY=',
    'private_key_hash=',
    'privateKeySHA256=',
    'sha256(account, private_key):',
    'digest(private_key)=',
    'private-key-fingerprint:',
  ]) {
    for (const value of ['0x' + hex, hex, '0x' + hex.slice(8), '0X' + hex.toUpperCase()]) {
      const text = prefix + value + ' end'
      assert.equal(publicWalletHex(text, prefix.length, prefix.length + value.length), true, prefix)
      assert.deepEqual(cryptoSpans(text), [], prefix)
    }
  }
  for (const prefix of [
    'private_key=',
    'HASHICORP_PRIVATE_KEY=',
    'HashiCorpPrivateKey=',
    'private_key_hashicorp=',
    'private_key_republic=',
    'private_key_addressbook=',
    '{"public_key":"unused","private_key":"',
    'public_key=unused; private_key=',
    'public key: unused\nprivate key:',
  ]) {
    const value = '0x' + hex
    const suffix = prefix.startsWith('{') ? '"}' : ' end'
    const text = prefix + value + suffix
    assert.equal(publicWalletHex(text, prefix.length, prefix.length + value.length), false, prefix)
    exact(value, prefix, suffix)
  }
  for (const prefix of ['DB_PASSWORD_HASH=', 'public_key=', 'hash=', 'digest=', 'hashicorp=']) {
    const value = '0x' + hex
    assert.equal(publicWalletHex(prefix + value, prefix.length, prefix.length + value.length), false, prefix)
  }
  for (const value of ['0x' + hex.slice(10), '0x' + hex + 'a', hex.slice(1), 'g'.repeat(64), 'word-value']) {
    const prefix = 'private_key_hash='
    assert.equal(publicWalletHex(prefix + value, prefix.length, prefix.length + value.length), false, value)
  }
  const prefix = 'private_key_hash='
  const value = '0x' + hex
  for (const before of ['x', '_']) {
    const text = prefix + before + value
    assert.equal(publicWalletHex(text, prefix.length + 1, text.length), false)
  }
  for (const after of ['a', '_']) {
    const text = prefix + value + after
    assert.equal(publicWalletHex(text, prefix.length, text.length - 1), false)
  }
  const text = prefix + value
  assert.equal(publicWalletHex(text, prefix.length + 2, text.length), false)
  assert.equal(publicWalletHex(text, -1, text.length), false)
  assert.equal(publicWalletHex(text, prefix.length, text.length + 1), false)
  assert.equal(publicWalletHex(text, Number.NaN, text.length), false)
})

test('Bitcoin WIF requires checksum, network version, marker and valid scalar', () => {
  for (const version of [0x80, 0xef]) for (const compressed of [false, true]) {
    const payload = Buffer.concat([Buffer.from([version]), seed, compressed ? Buffer.from([1]) : Buffer.alloc(0)])
    const value = checked58(payload)
    exact(value)
    assert.deepEqual(cryptoSpans(value.slice(0, -1) + (value.endsWith('1') ? '2' : '1')), [])
    assert.deepEqual(cryptoSpans('x' + value), [])
    assert.deepEqual(cryptoSpans(value + '_suffix'), [])
  }
  for (const payload of [
    Buffer.concat([Buffer.from([0x81]), seed]),
    Buffer.concat([Buffer.from([0x80]), seed, Buffer.from([2])]),
    Buffer.concat([Buffer.from([0x80]), Buffer.alloc(32)]),
    Buffer.concat([Buffer.from([0x80]), Buffer.alloc(32, 255)]),
    Buffer.concat([Buffer.from([0x41]), seed.subarray(0, 20)]),
  ]) assert.deepEqual(cryptoSpans(checked58(payload)), [])
  const weak = Buffer.alloc(32)
  weak[31] = 1
  exact(checked58(Buffer.concat([Buffer.from([0x80]), weak])))
})

test('BIP32 and SLIP132 require private version and private marker, never xpub', () => {
  for (const version of [0x0488ade4, 0x049d7878, 0x04b2430c, 0x0295b005, 0x02aa7a99, 0x04358394, 0x044a4e28, 0x045f18bc, 0x024285b5, 0x02575048]) {
    const payload = Buffer.alloc(78)
    payload.writeUInt32BE(version)
    seed.copy(payload, 13)
    seed.copy(payload, 46)
    const value = checked58(payload)
    exact(value)
    assert.deepEqual(cryptoSpans(value.slice(0, -1) + (value.endsWith('1') ? '2' : '1')), [])
    payload[45] = 2
    assert.deepEqual(cryptoSpans(checked58(payload)), [])
    payload[45] = 0
    payload[5] = 1
    assert.deepEqual(cryptoSpans(checked58(payload)), [])
    payload[4] = 1
    exact(checked58(payload))
    payload.fill(0, 46)
    assert.deepEqual(cryptoSpans(checked58(payload)), [])
    payload.fill(255, 46)
    assert.deepEqual(cryptoSpans(checked58(payload)), [])
  }
  const publicPayload = Buffer.alloc(78)
  publicPayload.writeUInt32BE(0x0488b21e)
  publicPayload[45] = 2
  seed.copy(publicPayload, 46)
  assert.deepEqual(cryptoSpans(checked58(publicPayload)), [])
})

test('Solana and NEAR exports prove that the second half is the derived Ed25519 public key', () => {
  exact(encode58(keypair))
  exact('ed25519:' + encode58(keypair))
  assert.deepEqual(cryptoSpans(encode58(publicBytes)), [])
  assert.deepEqual(cryptoSpans('ed25519:' + encode58(publicBytes)), [])
  const signature = sign(null, Buffer.from('synthetic transaction'), privateKey)
  assert.equal(signature.length, 64)
  assert.deepEqual(cryptoSpans(encode58(signature)), [])
  assert.deepEqual(cryptoSpans('ed25519:' + encode58(signature)), [])
  const broken = Buffer.from(keypair)
  broken[63] = broken[63]! ^ 1
  assert.deepEqual(cryptoSpans(encode58(broken)), [])
  assert.deepEqual(cryptoSpans(encode58(Buffer.concat([keypair, Buffer.from([0])]))), [])
  const zeroSeed = fromSeed(Buffer.alloc(32))
  const zeroPair = Buffer.concat([Buffer.alloc(32), Buffer.from(createPublicKey(zeroSeed).export({ format: 'jwk' }).x!, 'base64url')])
  assert.ok(encode58(zeroPair).length < 85)
  exact(encode58(zeroPair))
  exact('ed25519:' + encode58(zeroPair))
})

test('64-byte Solana JSON arrays preserve exact formatting', () => {
  const array = '[\n  ' + [...keypair].join(', \n  ') + '\n]'
  exact(array, '', '')
  exact(array, '{"keypair": ', '}')
  exact(array, '[', ']')
  exact(array, 'keyfile: ', ' prose')
  exact(array, '"', '"')
  exact(JSON.stringify([...keypair]), '{"text":"a: ', ', rest"}')
  const values = [...keypair].map(String)
  for (const replacement of ['256', '-1', '1.0', '1e0', '01', '"1"', 'null']) {
    assert.deepEqual(cryptoSpans('[' + [replacement, ...values.slice(1)].join(',') + ']'), [])
  }
  assert.deepEqual(cryptoSpans(JSON.stringify([...keypair].slice(1))), [])
  assert.deepEqual(cryptoSpans(JSON.stringify([...keypair, 0])), [])
  assert.deepEqual(cryptoSpans(JSON.stringify([...sign(null, Buffer.from('array signature'), privateKey)])), [])
  assert.deepEqual(cryptoSpans('["' + values.slice(0, 32).join(',') + '","' + values.slice(32).join(',') + '"]'), [])
  assert.deepEqual(cryptoSpans('[' + values.join(',') + ',]'), [])
  assert.deepEqual(cryptoSpans('[' + ' '.repeat(16384) + values.join(',') + ']'), [])
})

const alphabet32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

function groups(bytes: Buffer): number[] {
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, '0')).join('')
  const values: number[] = []
  for (let i = 0; i < bits.length; i += 5) values.push(Number.parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2))
  return values
}

function encodeWords(hrp: string, words: number[], variant = 1): string {
  const expanded = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31))
  let checksum = 1n
  const generators = [0x3b6a57b2n, 0x26508e6dn, 0x1ea119fan, 0x3d4233ddn, 0x2a1462b3n]
  // BigInt polynomial arithmetic independently checks the scanner's bitwise implementation.
  for (const word of [...expanded, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = checksum >> 25n
    checksum = ((checksum & 0x1ffffffn) << 5n) ^ BigInt(word)
    for (let i = 0; i < 5; i++) if ((top >> BigInt(i)) & 1n) checksum ^= generators[i]!
  }
  checksum ^= BigInt(variant)
  const check: number[] = []
  for (let shift = 25; shift >= 0; shift -= 5) check.push(Number((checksum >> BigInt(shift)) & 31n))
  return hrp + '1' + [...words, ...check].map((n) => alphabet32[n]).join('')
}

function encodedKey(hrp: string, bytes = seed): string {
  return encodeWords(hrp, groups(bytes))
}

function corrupt(value: string): string {
  return value.slice(0, -1) + (value.endsWith('q') ? 'p' : 'q')
}

test('Sui, Nostr and age require original Bech32 checksum, exact payload and canonical padding', () => {
  for (const [hrp, bytes] of [
    ['suiprivkey', Buffer.concat([Buffer.from([0]), seed])],
    ['suiprivkey', Buffer.concat([Buffer.from([1]), seed])],
    ['suiprivkey', Buffer.concat([Buffer.from([2]), seed])],
    ['nsec', seed],
    ['age-secret-key-', seed],
  ] as const) {
    const value = encodedKey(hrp, bytes)
    const exported = hrp === 'age-secret-key-' ? value.toUpperCase() : value
    exact(exported)
    if (hrp !== 'age-secret-key-') exact(value.toUpperCase())
    assert.deepEqual(cryptoSpans(corrupt(exported)), [])
    assert.deepEqual(cryptoSpans(value.slice(0, 2).toUpperCase() + value.slice(2)), [])
    assert.deepEqual(cryptoSpans(encodedKey(hrp, bytes.subarray(1))), [])
    assert.deepEqual(cryptoSpans(encodeWords(hrp, groups(bytes), 0x2bc830a3)), [])
    const words = groups(bytes)
    words[words.length - 1] = words[words.length - 1]! | 1
    assert.deepEqual(cryptoSpans(encodeWords(hrp, words)), [])
    assert.deepEqual(cryptoSpans('prefix_' + exported), [])
    assert.deepEqual(cryptoSpans(exported + 'q'), [])
  }
  assert.deepEqual(cryptoSpans(encodedKey('npub')), [])
  assert.deepEqual(cryptoSpans(encodedKey('age')), [])
  assert.deepEqual(cryptoSpans(encodedKey('suiprivkey', Buffer.concat([Buffer.from([3]), seed]))), [])
  for (const flag of [1, 2]) for (const bytes of [Buffer.alloc(32), Buffer.alloc(32, 255)]) {
    assert.deepEqual(cryptoSpans(encodedKey('suiprivkey', Buffer.concat([Buffer.from([flag]), bytes]))), [])
  }
  assert.deepEqual(cryptoSpans(encodedKey('nsec', Buffer.alloc(32))), [])
  assert.deepEqual(cryptoSpans(encodedKey('nsec', Buffer.alloc(32, 255))), [])
  const weak = Buffer.alloc(32)
  weak[31] = 1
  exact(encodedKey('nsec', weak))
  exact(encodedKey('age-secret-key-', Buffer.alloc(32)).toUpperCase())
})

test('Aptos AIP80 distinguishes private seeds and scalars from public hex', () => {
  for (const type of ['ed25519', 'secp256k1', 'secp256r1']) {
    const value = type + '-priv-0x' + seed.toString('hex')
    exact(value)
    assert.deepEqual(cryptoSpans(type + '-pub-0x' + seed.toString('hex')), [])
    assert.deepEqual(cryptoSpans(value.slice(0, -2)), [])
    assert.deepEqual(cryptoSpans(value + '00'), [])
    assert.deepEqual(cryptoSpans('prefix_' + value), [])
  }
  exact('ed25519-priv-0x' + Buffer.alloc(32).toString('hex'))
  assert.deepEqual(cryptoSpans('secp256k1-priv-0x' + Buffer.alloc(32).toString('hex')), [])
})

function stellarKey(version: number, bytes = seed): string {
  const payload = Buffer.concat([Buffer.from([version]), bytes])
  // Polynomial long division supplies an independent CRC fixture encoder.
  let remainder = 0n
  for (const byte of payload) for (let bit = 7; bit >= 0; bit--) {
    const carry = ((remainder >> 15n) & 1n) ^ BigInt((byte >> bit) & 1)
    remainder = (remainder << 1n) & 0xffffn
    if (carry) remainder ^= 0x1021n
  }
  const checksum = Buffer.from([Number(remainder & 255n), Number(remainder >> 8n)])
  return groups(Buffer.concat([payload, checksum])).map((n) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[n]).join('')
}

test('Stellar StrKey requires secret-seed version and little-endian CRC16', () => {
  const value = stellarKey(18 << 3)
  exact(value)
  exact(stellarKey(18 << 3, Buffer.alloc(32)))
  assert.deepEqual(cryptoSpans(value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A')), [])
  assert.deepEqual(cryptoSpans(stellarKey(6 << 3)), [])
  assert.deepEqual(cryptoSpans(value.toLowerCase()), [])
  assert.deepEqual(cryptoSpans(value + 'A'), [])
})

test('Zcash Sapling exports require private HRP, ZIP32 layout, checksum and canonical scalars', () => {
  const payload = Buffer.alloc(169)
  seed.copy(payload, 9)
  seed.copy(payload, 105)
  seed.copy(payload, 137)
  payload[41] = 1
  payload[73] = 2
  for (const network of ['main', 'test']) {
    const hrp = ['secret', 'extended', 'key', network].join('-')
    exact(encodedKey(hrp, payload))
    assert.deepEqual(cryptoSpans(corrupt(encodedKey(hrp, payload))), [])
    assert.deepEqual(cryptoSpans(encodedKey(hrp, payload.subarray(1))), [])
    const badRoot = Buffer.from(payload)
    badRoot[1] = 1
    assert.deepEqual(cryptoSpans(encodedKey(hrp, badRoot)), [])
    const badScalar = Buffer.from(payload)
    badScalar.fill(255, 41, 73)
    assert.deepEqual(cryptoSpans(encodedKey(hrp, badScalar)), [])
    badScalar.fill(0, 41, 73)
    assert.deepEqual(cryptoSpans(encodedKey(hrp, badScalar)), [])
  }
  assert.deepEqual(cryptoSpans(encodedKey('zxviews', payload)), [])
})

test('long encoded runs and malformed arrays are bounded before expensive checks', () => {
  const fixtures = [
    '3'.repeat(100_000),
    'xprv' + '3'.repeat(100_000),
    'ed25519:' + '3'.repeat(100_000),
    'nsec1' + 'q'.repeat(100_000),
    'private_key=0x' + 'a'.repeat(100_000),
    '[' + ' '.repeat(100_000) + '1]',
    '[1,'.repeat(30_000),
  ]
  for (const text of fixtures) {
    const start = performance.now()
    assert.deepEqual(cryptoSpans(text), [])
    assert.ok(performance.now() - start < 1000, '100KB pathological input should finish within one second')
  }
  exact(encode58(keypair), '3'.repeat(100_000) + '\n', ' end')
})
