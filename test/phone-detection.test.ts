import test from 'node:test'
import assert from 'node:assert/strict'

import { phoneContextAllowed, phoneSpans } from '../src/redact/phones.ts'

function found(text: string): string[] {
  const spans = phoneSpans(text)
  for (const span of spans) {
    assert.equal(span.kind, 'PHONE')
    assert.equal(span.by, 'rule')
  }
  return spans.map((s) => text.slice(s.start, s.end))
}

test('explicit known country codes protect the complete formatted number', () => {
  for (const number of ['+86 139 1234 5678', '+1 415-555-0132', '+81 90-1234-5678', '+44 7700 900123', '+49 30 1234567', '+33 1 23 45 67 89', '+14155550132', '+1 (415) 555-0132']) {
    assert.deepEqual(found(`Reach ${number}.`), [number], number)
  }
})

test('unknown codes, impossible lengths and fragments of identifiers are rejected', () => {
  for (const text of ['+999 123 456 7890', '+1 123-456-7890', '+44 07700 900123', '+33 1234', '+1 41555501321234567890', 'run_+14155550132', '+14155550132abcdef', 'price +14155550132', 'phone order_id: +1 415-555-0132', 'account: +44 7700 900123']) {
    assert.deepEqual(found(text), [], text)
  }
})

test('offsets remain UTF-16 positions next to non-BMP text', () => {
  const text = '😀联系 +81 90-1234-5678!'
  assert.deepEqual(phoneSpans(text), [{ start: text.indexOf('+'), end: text.indexOf('!'), kind: 'PHONE', by: 'rule' }])
})

test('domestic mainland mobiles require a nearby phone label in this complementary scanner', () => {
  for (const number of ['139 1234 5678', '139-1234-5678', '139 12345678', '13912345678']) {
    for (const label of ['phone: ', 'mobile=', '手机是 ', '联系电话：', 'contactPhone: ', 'phone_number: ']) {
      assert.deepEqual(found(`${label}${number}`), [number], `${label}${number}`)
    }
    assert.deepEqual(found(number), [], number)
  }
  assert.deepEqual(found('{"phone": "13912345678"}'), ['13912345678'])
  assert.deepEqual(found('{"phone": 13912345678}'), [])
})

test('contextual landlines cover familiar Chinese and international domestic groupings', () => {
  for (const number of ['(212)555-0199', '212-555-0199', '(010) 5555-0199', '010-55550199', '0755 2345 6789', '01055550199', '020 7946 0958', '01632 960123', '03-1234-5678', '090-1234-5678', '030 1234567', '01 23 45 67 89']) {
    assert.deepEqual(found(`call ${number}`), [number], number)
    assert.deepEqual(found(number), [], number)
  }
})

test('marked extensions are included in the span rather than left as numeric fragments', () => {
  for (const number of ['+1 415-555-0132 ext. 42', '(212)555-0199x123', '010-55550199 分机 4567', '+44 20 7946 0958 extension: 12']) {
    assert.deepEqual(found(`tel: ${number}`), [number], number)
  }
  assert.deepEqual(found('call (212)555-0199 ext. 42.'), ['(212)555-0199 ext. 42'])
  assert.deepEqual(found('phone: (212)555-0199 ext. 123456789'), [])
})

test('space and tab separated numbers stay separate values', () => {
  // Built from char codes: a literal number in a source file may be normalized.
  const first = String.fromCharCode(49, 51, 56, 49, 50, 51, 52, 53, 54, 55, 56)
  const second = String.fromCharCode(49, 51, 57, 49, 50, 51, 52, 53, 54, 55, 57)
  assert.deepEqual(found(`手机 ${first} ${second}`), [first, second])
  assert.deepEqual(found(`手机 ${first} 100`), [first])
  assert.deepEqual(found(`手机 ${first}\t${second}`), [first, second])
  assert.deepEqual(found(`手机 ${first} 元`), [first])
})

test('extension markers without a number keep the phone itself', () => {
  const number = String.fromCharCode(49, 51, 56, 49, 50, 51, 52, 53, 54, 55, 56)
  assert.deepEqual(found(`call ${number} ext`), [number])
  assert.deepEqual(found(`call ${number} extension list`), [number])
  assert.deepEqual(found(`call ${number} ext`), [number])
  assert.deepEqual(found(`call ${number} ext. 12A`), [`${number} ext. 12A`])
})

test('telephone cues are local and never override a nearer identifier or financial label', () => {
  const cases = [
    'phone order 139 1234 5678', 'phone invoice: +1 415-555-0132',
    'contact run_id=+81 90-1234-5678', 'mobileAccountNumber: +44 7700 900123',
    '{"phoneOrderId": "+86 139 1234 5678"}', '电话订单号：139 1234 5678',
    '联系电话 账号 139 1234 5678', 'phone number order # +1 415-555-0132',
    `phone ${'unrelated '.repeat(8)}139 1234 5678`,
    `${'x'.repeat(48)}phone: 139 1234 5678`, '123phone: 139 1234 5678',
    'phone metadata timestamp: +14155550132', 'call version +14155550132',
    'phone USD +14155550132', 'phone $ +14155550132', '+14155550132 USD',
    '+14155550132%', 'phone: 13912345678 milliseconds',
  ]
  for (const text of cases) assert.deepEqual(found(text), [], text)
  assert.deepEqual(found('order processed; phone: +1 415-555-0132'), ['+1 415-555-0132'])
})

test('dates, versions, JSON scalars, prices, hashes and long digit runs are not phone fragments', () => {
  const cases = [
    'phone: 2026-12-03 21:09:46', 'call 2026-12-03T21:09:46+08:00',
    'phone: 20261203210946', 'phone: 1.39.1234.5678', 'phone: v13912345678',
    '{"phone":13912345678}', '{"contactNumber": 13912345678}',
    '{"phone": [13912345678]}', '{"count": 13912345678}',
    'phone: 5.13912345678', 'phone: +14155550132.99', 'phone: -13912345678',
    'phone: 0x13912345678abc', 'phone: abc13912345678def',
    'phone: 1f0e3dad-9990-4b5c-8a1b-13912345678a',
    'phone: 4111 1111 1111 1111', 'phone: 139 1234 5678 00000000',
    'phone: 1391234567800000000000000', 'phone: +14155550132/path',
    'phone: 212-555-0199:22', 'phone: 139 - - 1234 5678',
  ]
  for (const text of cases) assert.deepEqual(found(text), [], text)
})

test('ordinary prose and punctuation do not look like extension markers', () => {
  for (const ending of ['.', ', ask for Alice', ' extra details', ' xylophone', '!']) {
    assert.deepEqual(found(`call (212)555-0199${ending}`), ['(212)555-0199'], ending)
  }
  assert.deepEqual(found('Please call me at (212) 555-0199.'), ['(212) 555-0199'])
  assert.deepEqual(found('mobile: 139\u00a01234\u00a05678'), ['139\u00a01234\u00a05678'])
  assert.deepEqual(found('fax: +1\t415\t555\t0132'), ['+1\t415\t555\t0132'])
  assert.deepEqual(found('Contact (+1 415-555-0132).'), ['+1 415-555-0132'])
})

test('unsupported formats are rejected rather than guessed', () => {
  for (const text of ['+44 (0)7700 900123', 'phone: 555-0199', 'phone: 13912 345678', 'phone: １３９１２３４５６７８', 'phone: ((212))555-0199', 'phone: +1 415.555.0132']) {
    assert.deepEqual(found(text), [], text)
  }
})

test('legacy context helper preserves no-cue coverage without revalidating the number format', () => {
  for (const text of ['13912345678', '+86-13912345678', '+999 123 456 7890', 'not a phone format']) {
    assert.equal(phoneContextAllowed(text, 0, text.length), true, text)
  }
  assert.deepEqual(found('+999 123 456 7890'), [])
  for (const [text, value] of [
    ['phone:13912345678', '13912345678'],
    ['Contact (+1 415-555-0132).', '+1 415-555-0132'],
    ['phone_number: 13912345678', '13912345678'],
  ] as const) {
    const start = text.indexOf(value)
    assert.equal(phoneContextAllowed(text, start, start + value.length), true, text)
  }
})

test('legacy context helper vetoes identifiers, amounts, numeric suffixes and technical boundaries', () => {
  for (const [text, value] of [
    ['order: +86-13912345678', '+86-13912345678'],
    ['phone order_id: 13912345678', '13912345678'],
    ['phoneAccountNumber: 13912345678', '13912345678'],
    ['version: 13912345678', '13912345678'],
    ['phone: 13912345678 USD', '13912345678'],
    ['phone: 13912345678 milliseconds', '13912345678'],
    ['phone $ 13912345678', '13912345678'],
    ['phone: 13912345678%', '13912345678'],
    ['phone: /13912345678/path', '13912345678'],
    ['phone: 0x13912345678abc', '13912345678'],
    ['phone: 139123456780000000000', '13912345678'],
    ['phone: 000000013912345678', '13912345678'],
    ['phone: 5.13912345678', '13912345678'],
    ['phone: +8613912345678.99', '+8613912345678'],
    ['phone: +8613912345678:12', '+8613912345678'],
  ] as const) {
    const start = text.indexOf(value)
    assert.ok(start >= 0, text)
    assert.equal(phoneContextAllowed(text, start, start + value.length), false, text)
  }
})

test('legacy matches cannot revive fragments of rejected complete grouped runs or extensions', () => {
  for (const [text, value] of [
    ['phone:13912345678 00000000', '13912345678'],
    ['phone:+86 13912345678 00000000', '+86 13912345678'],
    ['phone:13912345678 ext.123456789', '13912345678'],
    ['+999 13912345678', '13912345678'],
    ['+1 13912345678', '13912345678'],
    ['phone:00000000 13912345678', '13912345678'],
    ['phone:13912345678 (00000000)', '13912345678'],
    ['phone:13912345678 extension:1234567', '13912345678'],
    ['phone:13912345678 分机 1234567', '13912345678'],
    ['phone:13912345678 ext.123456789abcdef', '13912345678'],
  ] as const) {
    assert.deepEqual(found(text), [], text)
    const start = text.indexOf(value)
    assert.equal(phoneContextAllowed(text, start, start + value.length), false, text)
  }
  for (const text of ['13912345678', '+86 13912345678', '+8613912345678', '86-13912345678', '(13912345678)']) {
    const start = text.startsWith('(') ? 1 : 0
    const end = text.endsWith(')') ? text.length - 1 : text.length
    assert.equal(phoneContextAllowed(text, start, end), true, text)
  }
  const text = 'phone:13912345678 ext.42.'
  assert.equal(phoneContextAllowed(text, 6, 17), true)
  assert.deepEqual(found(text), ['13912345678 ext.42'])
})

test('legacy neighbor checks stay bounded across dense matches and saturated spacing windows', () => {
  for (const text of [`${' '.repeat(100000)}13912345678`, `13912345678${' '.repeat(100000)}00000000`]) {
    const start = text.indexOf('13912345678')
    const began = performance.now()
    assert.equal(phoneContextAllowed(text, start, start + 11), false)
    assert.ok(performance.now() - began < 1000, 'saturated formatting window exceeded the helper budget')
  }
  // A tab is a field boundary: each number stays its own value.
  const text = '13912345678\t'.repeat(30000)
  const began = performance.now()
  for (let start = 0; start < text.length; start += 12) assert.equal(phoneContextAllowed(text, start, start + 11), true)
  assert.ok(performance.now() - began < 1000, 'dense legacy matches exceeded the helper budget')
})

test('failed extension values cannot become fresh scanner or legacy phone candidates', () => {
  for (const marker of ['ext ', 'ext. ', 'extension: ', 'x ', 'X ', '分机 ', '分機 ', '转 ']) {
    const text = `phone:13912345678 ${marker}13912345678`
    assert.deepEqual(found(text), [], marker)
    for (const m of text.matchAll(/(?:\+?86[- ]?)?1[3-9]\d{9}/g)) {
      assert.equal(phoneContextAllowed(text, m.index, m.index + m[0].length), false, marker)
    }
  }
})

test('dense valid and invalid inputs are scanned without retrying suffixes of oversized runs', () => {
  const cases = [
    `phone: ${'13912345678'.repeat(20000)}`,
    `phone: +1 ${'415 '.repeat(50000)}`,
    `phone: ${'('.repeat(100000)}13912345678`,
    'phone: +999 123-456-7890;'.repeat(10000),
    `phone: ${'a'.repeat(100000)}13912345678abcdef`,
  ]
  for (const text of cases) {
    const start = performance.now()
    assert.deepEqual(phoneSpans(text), [])
    assert.ok(performance.now() - start < 1000, 'rejected input exceeded the scanner budget')
  }
  const text = 'call (212)555-0199;'.repeat(5000)
  const start = performance.now()
  assert.equal(phoneSpans(text).length, 5000)
  assert.ok(performance.now() - start < 1000, 'dense valid input exceeded the scanner budget')
})
