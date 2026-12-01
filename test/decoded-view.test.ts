import test from 'node:test'
import assert from 'node:assert/strict'

import { decodedView } from '../src/redact/find.ts'

function assertAligned(raw: string, expected?: string): void {
  const view = decodedView(raw)
  if (expected !== undefined) assert.equal(view.text, expected)
  assert.equal(view.match.length, view.text.length)
  assert.equal(view.at.length, view.text.length + 1)
  assert.equal(view.at[0], 0)
  assert.equal(view.at[view.text.length], raw.length)
  for (let i = 0; i < view.text.length; i++) {
    assert.ok((view.at[i] as number) < (view.at[i + 1] as number))
    if (view.match[i] !== view.text[i]) {
      assert.ok(view.text[i] === '"' || view.text[i] === '\\')
      assert.equal(view.match[i], '~')
    }
  }
}

test('decoded text and rule view preserve code-unit positions and monotonic raw offsets', () => {
  for (const raw of ['', '\\', '\\q', '\\u12xz', '\\u0061', '\\uD83D\\uDE00', '\\"a', '\\\\a', 'a\\n\\t\\r\\/b']) {
    assertAligned(raw)
  }
  // A fixed seed makes Unicode, escaping and invalid-suffix coverage reproducible.
  let seed = 0x1a2b3c4d
  const chars = ['a', '7', ' ', '/', '~', '"', '\\', '\n', '\t', '\r', '\0', '汉', '😀']
  for (let n = 0; n < 512; n++) {
    let value = ''
    for (let i = 0; i < 32; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      value += chars[seed % chars.length]
    }
    const raw = JSON.stringify(value)
    assertAligned(raw, '"' + value + '"')
    assertAligned(raw + '\\u12xz\\')
  }
})
