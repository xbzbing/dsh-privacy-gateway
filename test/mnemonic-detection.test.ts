import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { BIP39_ENGLISH } from '../src/redact/bip39-english.ts'
import { mnemonicSpans } from '../src/redact/mnemonic.ts'

// These are public zero-entropy vectors, assembled without using a live wallet.
const VECTOR = [...Array<string>(11).fill('abandon'), 'about']
const PHRASE = VECTOR.join(' ')

function expectPhrase(text: string, phrase: string) {
  const start = text.indexOf(phrase)
  assert.ok(start >= 0)
  assert.deepEqual(mnemonicSpans(text), [{ start, end: start + phrase.length, kind: 'SECRET', by: 'rule' }])
}

test('the inlined official wordlist retains its indices and verified source bytes', () => {
  assert.equal(BIP39_ENGLISH.length, 2048)
  assert.equal(new Set(BIP39_ENGLISH).size, 2048)
  assert.equal(BIP39_ENGLISH[0], 'abandon')
  assert.equal(BIP39_ENGLISH[2047], 'zoo')
  const source = BIP39_ENGLISH.join('\n') + '\n'
  assert.equal(createHash('sha256').update(source).digest('hex'), '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda')
})

test('quoted assignments and bare values use exact original UTF16 spans', () => {
  expectPhrase('seed="' + PHRASE + '"', PHRASE)
  expectPhrase('🧪 wallet_seed_phrase = "' + PHRASE + '"', PHRASE)
  expectPhrase('My recovery phrase is ' + PHRASE + '.', PHRASE)
  expectPhrase('{"mnemonic": "' + PHRASE + '", "status": "public test"}', PHRASE)
})

test('dictionary text and instructions without an immediate value do not match', () => {
  for (const text of [PHRASE, 'Please save your recovery phrase in a secure place.', 'A mnemonic uses entropy and a checksum.', 'seed: ' + VECTOR.slice(0, 11).join(' '), 'seed: ' + PHRASE + ' ability']) {
    assert.deepEqual(mnemonicSpans(text), [])
  }
  // A complete phrase followed by prose is still a mnemonic: the words before
  // the prose must not be sent in clear.
  const trailing = mnemonicSpans('seed: ' + PHRASE + ' notaword')
  assert.equal(trailing.length, 1)
  assert.equal(trailing[0]!.end, 'seed: '.length + PHRASE.length)
})

test('a complete phrase ends at prose punctuation and at the next YAML key', () => {
  for (const text of [
    '助记词：' + PHRASE + '。请保存',
    '助记词：' + PHRASE + '，请保存',
    'seed: ' + PHRASE + ', ok',
    'seed: ' + PHRASE + ' - note',
    'mnemonic: ' + PHRASE + '\naddress: 0x1234',
    'seed: ' + PHRASE + '\nnote: hello',
  ]) expectPhrase(text, PHRASE)
})

test('a rejected phrase cannot reinterpret seed words as cues for a partial suffix', () => {
  const withCueWord = ['seed', ...VECTOR]
  const withCueSuffix = ['ability', 'ability', 'seed', 'phrase', ...VECTOR]
  const distantCueWord = [...Array<string>(1000).fill('ability'), 'seed', 'phrase', ...VECTOR]
  for (const words of [withCueWord, withCueSuffix, distantCueWord]) {
    assert.deepEqual(mnemonicSpans('mnemonic: ' + words.join(' ')), [])
    assert.deepEqual(mnemonicSpans(words.join(' ')), [])
  }
})

test('all standard counts accept public synthetic zero-entropy BIP39 vectors', () => {
  for (const count of [12, 15, 18, 21, 24]) {
    const entropy = Buffer.alloc(count * 4 / 3)
    const checksum = createHash('sha256').update(entropy).digest()[0]! >>> (8 - count / 3)
    const phrase = [...Array<string>(count - 1).fill('abandon'), BIP39_ENGLISH[checksum]!].join(' ')
    expectPhrase('mnemonic = "' + phrase + '"', phrase)
  }
})

test('generic recovery candidates do not pretend every format has a BIP39 checksum', () => {
  const compatible25 = [...Array<string>(24).fill('ability'), 'zoo'].join(' ')
  const invalidBIP39Checksum = Array<string>(12).fill('abandon').join(' ')
  expectPhrase('recovery words: ' + compatible25, compatible25)
  expectPhrase('mnemonic: ' + invalidBIP39Checksum, invalidBIP39Checksum)
})

test('multilingual labels still match only the complete English vocabulary', () => {
  for (const cue of ['SEED', 'seedPhrase', 'mnemonic_words', 'recovery', 'recovery seed', 'recovery seed phrase', '助记词', '助記詞', 'シードフレーズ', 'ニーモニック', 'リカバリーフレーズ', '復元フレーズ', '시드 문구', '니모닉', '니모닉 문구', '복구 구문', '복구 문구', '복원 문구']) {
    expectPhrase(cue + ': "' + PHRASE + '"', PHRASE)
  }
  expectPhrase('助记词为：' + PHRASE, PHRASE)
  expectPhrase('シードフレーズは「' + PHRASE + '」', PHRASE)
  expectPhrase('복구 문구는 "' + PHRASE + '"', PHRASE)
  assert.deepEqual(mnemonicSpans('助记词: 的 '.repeat(12)), [])
})

test('case and whitespace are preserved across typical multiline wrapping', () => {
  const phrase = VECTOR.map((word, i) => i % 2 === 0 ? word.toUpperCase() : word).join(' \t\r\n  ')
  expectPhrase('mnemonic: "' + phrase + '"', phrase)
  const ideographic = VECTOR.join('\u3000')
  expectPhrase('助記詞：「' + ideographic + '」', ideographic)
  const wrapped = VECTOR.slice(0, 6).join(' ') + '\n  ' + VECTOR.slice(6).join(' ')
  expectPhrase('recovery phrase:\n  ' + wrapped, wrapped)
  expectPhrase('seed: |\n  ' + wrapped, wrapped)
})

test('unsupported counts never select a supported prefix', () => {
  for (const count of [0, 1, 2, 11, 13, 14, 16, 17, 19, 20, 22, 23, 26, 30, 36, 48, 1000]) {
    const phrase = Array<string>(count).fill('ability').join(' ')
    assert.deepEqual(mnemonicSpans('mnemonic="' + phrase + '"'), [])
    assert.deepEqual(mnemonicSpans('recovery phrase: ' + phrase), [])
  }
})

test('invalid tokens reject the complete candidate rather than part of a word', () => {
  for (const invalid of ['notaword', 'abandonment', 'abando', 'about1', 'a-bout', 'about_suffix', 'abouté', '关于', '${word}']) {
    const words = [...VECTOR]
    words[5] = invalid
    assert.deepEqual(mnemonicSpans('seed: "' + words.join(' ') + '"'), [])
  }
  for (const suffix of [' ability', ' notaword', '_suffix', '.invalid', ', ability']) {
    const spans = mnemonicSpans('mnemonic: ' + PHRASE + suffix)
    // Another wordlist word is a longer (unsupported) phrase; other delimiters
    // end a complete phrase and it stays masked.
    if (suffix === ' ability') assert.deepEqual(spans, [])
    else {
      assert.equal(spans.length, 1, suffix)
      assert.equal(spans[0]!.end, 'mnemonic: '.length + PHRASE.length, suffix)
    }
  }
})

test('quote, JSON member and array boundaries cannot stitch partial phrases together', () => {
  const first = VECTOR.slice(0, 6).join(' ')
  const second = VECTOR.slice(6).join(' ')
  for (const text of [
    '{"seed":"' + first + '","other":"' + second + '"}',
    '{"seed":"instructions","other":"' + PHRASE + '"}',
    '{"seed":["' + first + '","' + second + '"]}',
    '{"description":"mnemonic","other":"' + PHRASE + '"}',
    'mnemonic: "' + PHRASE,
    'mnemonic: "' + PHRASE + "'",
    'mnemonic: "' + PHRASE + '."',
  ]) assert.deepEqual(mnemonicSpans(text), [])
  expectPhrase('{"description":"mnemonic: ' + PHRASE + '","other":"' + second + '"}', PHRASE)
})

test('cue lookahead and phrase gaps do not cross distant paragraphs or oversized whitespace', () => {
  for (const text of [
    'seed:\n\n' + PHRASE,
    'mnemonic: ' + ' '.repeat(100) + PHRASE,
    'mnemonic: "' + VECTOR.join(' '.repeat(100)) + '"',
    'mnemonic: "' + VECTOR.slice(0, 6).join(' ') + '\n\n' + VECTOR.slice(6).join(' ') + '"',
    'recovery instructions:\n' + PHRASE,
  ]) assert.deepEqual(mnemonicSpans(text), [])
  expectPhrase('seed: ' + PHRASE + '\n\nUnrelated paragraph.', PHRASE)
})

test('the phrase window rejects oversize candidates even when each individual gap is allowed', () => {
  const withinWindow = Array<string>(25).fill('abstract').join(' '.repeat(22))
  expectPhrase('mnemonic: "' + withinWindow + '"', withinWindow)
  const beyondWindow = Array<string>(12).fill('abstract').join(' '.repeat(64))
  assert.deepEqual(mnemonicSpans('mnemonic: "' + beyondWindow + '"'), [])
})

test('algorithm names, dictionary lists, instruction text and cue substrings stay unchanged', () => {
  for (const text of [
    'PBKDF2 derives a seed from a mnemonic and a passphrase.',
    'mnemonic algorithm: entropy checksum wordlist PBKDF2 HMAC SHA512',
    'mnemonic wordlist: ' + BIP39_ENGLISH.join(' '),
    'seed_wordlist: ' + PHRASE,
    BIP39_ENGLISH.join('\n'),
    'seedling: ' + PHRASE,
    'mnemonicAlgorithm = "' + PHRASE + '"',
    'Your recovery phrase should be stored offline and never shared.',
    'Write down the seed phrase and enter it to restore the wallet.',
  ]) assert.deepEqual(mnemonicSpans(text), [])
})

test('a later explicitly assigned phrase remains detectable after a rejected run', () => {
  for (const cue of ['seed', 'seed phrase', 'mnemonic', 'recovery words']) {
    expectPhrase('mnemonic: ' + 'ability '.repeat(26) + cue + ': "' + PHRASE + '"', PHRASE)
  }
  const text = 'mnemonic: "' + PHRASE + '"; recovery: "' + PHRASE + '"'
  assert.equal(mnemonicSpans(text).length, 2)
})

test('long cue storms and oversized runs stay within a linear scanning budget', { timeout: 5000 }, () => {
  const inputs = [
    'mnemonic: notaword\n'.repeat(30000),
    'mnemonic: ' + 'ability '.repeat(150000) + 'seed phrase ' + PHRASE,
    'x'.repeat(1200000),
  ]
  const before = performance.now()
  for (const text of inputs) assert.deepEqual(mnemonicSpans(text), [])
  const elapsed = performance.now() - before
  assert.ok(elapsed < 2000, 'long-input scans exceeded 2000 ms: ' + elapsed)
})
