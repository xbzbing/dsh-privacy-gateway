import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { defaults, resolveConfig } from '../src/config.ts'
import { PrivacyEngine } from '../src/engine.ts'
import { fileNameValue, pathValue } from '../src/redact/checks.ts'
import { ValueTable } from '../src/redact/known.ts'
import { Masker } from '../src/redact/mask.ts'
import { maskStructuredRequest, type WireRequest } from '../src/stream.ts'

// Split synthetic fixtures keep complete credential literals out of the source.
const TOKENS = ['model', 'tokens.txt'].join('/')
const MODEL = ['model', 'model.int8.onnx'].join('/')
const SECRET = ['Q7fK2mZx9RtL', '4wVbAb3Cd9'].join('/')
const API_KEY = 'sk-' + 'proj-' + 'Ab3Cd9Ef1Gh7Ij2Kl8Mn4Op6'
const OPTIONS = { secrets: true, protectEnvBlock: true, protectTools: true }

function setup(shape = false) {
  const table = new ValueTable(5000)
  const masker = new Masker(randomBytes(32), table, { ...OPTIONS, shape })
  return { masker, table }
}

test('relative files use the existing extension allowlist, not a blanket slash exemption', () => {
  const backslash = String.fromCharCode(92)
  for (const value of [TOKENS, MODEL, ['models', 'vae', 'weights.SAFETENSORS'].join('/'), 'tokens.txt', ['models', 'vae.bin'].join(backslash), ['models', 'vae', 'weights.SAFETENSORS'].join(backslash)]) {
    assert.equal(fileNameValue(value), true)
  }
  for (const value of [SECRET, SECRET + '=', SECRET + '.opaque', 'model/', 'model//tokens.txt', '/' + TOKENS, 'model/.txt', TOKENS + '+suffix', 'model' + backslash, 'model' + backslash + backslash + 'tokens.txt']) {
    assert.equal(fileNameValue(value), false)
  }
})

test('named relative file paths survive text, JSON, YAML and TOML without learning values', () => {
  for (const shape of [false, true]) {
    const { masker, table } = setup(shape)
    for (const content of [
      `tokens="${TOKENS}"`,
      `api_key="${MODEL}"`,
      JSON.stringify({ token: TOKENS, key: MODEL }),
      `tokens: |\n  ${TOKENS}\n`,
      `password = """\n${MODEL}\n"""`,
    ]) {
      const result = masker.maskText(content)
      assert.equal(result.text, content)
      assert.equal(result.n, 0)
      assert.deepEqual(result.hits, [])
    }
    assert.equal(table.size, 0)
  }
})

test('the file exemption reaches CJK wordings and Windows backslash paths', () => {
  for (const content of [`密钥为 ${TOKENS}`, `密码：${TOKENS}`, `api_key 为 ${TOKENS}`]) {
    for (const escaped of [false, true]) {
      const { masker } = setup()
      const result = masker.maskText(escaped ? JSON.stringify({ command: content }) : content, escaped)
      assert.equal(result.n, 0)
      assert.equal(result.text, escaped ? JSON.stringify({ command: content }) : content)
    }
  }
  const backslash = String.fromCharCode(92)
  const short = ['models', 'vae.bin'].join(backslash)
  const long = ['models-v2', 'vae.bin'].join(backslash)
  assert.equal(fileNameValue(short), true)
  assert.equal(fileNameValue(long), true)
  assert.equal(setup().masker.maskText(`tokens="${short}"`).n, 0, 'a path below the named-value threshold need not match')
  for (const content of [`tokens="${long}"`, `密码：${long}`, `密钥为 ${long}`, `api_key 为 ${long}`]) {
    for (const escaped of [false, true]) {
      const { masker } = setup()
      const raw = escaped ? JSON.stringify({ command: content }) : content
      const result = masker.maskText(raw, escaped)
      assert.equal(result.n, 0, content)
      assert.equal(result.text, raw)
    }
  }
  for (const value of ['~' + backslash + 'models', '.' + backslash + 'models', '..' + backslash + 'models', 'C:' + backslash + 'Users' + backslash + 'me' + backslash + 'models', 'C:/Users/me/models']) {
    assert.equal(pathValue(value), true, value)
  }
  for (const value of ['C:' + backslash, 'C:/', backslash + 'models' + backslash + 'vae.bin', 'models' + backslash + 'vae.bin']) {
    assert.equal(pathValue(value), false, value)
  }
  for (const content of [`password=${'~' + backslash + 'models' + backslash + 'vae.bin'}`, `password=${'C:' + backslash + 'Users' + backslash + 'me' + backslash + 'models' + backslash + 'vae.bin'}`]) {
    for (const escaped of [false, true]) {
      const { masker } = setup()
      const raw = escaped ? JSON.stringify({ command: content }) : content
      const result = masker.maskText(raw, escaped)
      assert.equal(result.n, 0, content)
      assert.equal(result.text, raw)
    }
  }
})

test('vendor-key kinds and actions agree between plain text and escaped tool code', () => {
  const content = `api_key="${API_KEY}"`
  for (const shape of [false, true]) {
    for (const escaped of [false, true]) {
      for (const action of ['warn', 'block'] as const) {
        const actions = action === 'warn' ? { API_KEY: 'warn', SECRET: 'block' } as const : { API_KEY: 'block', SECRET: 'warn' } as const
        const masker = new Masker(randomBytes(32), new ValueTable(5000), { ...OPTIONS, shape, actions })
        const raw = escaped ? JSON.stringify({ command: content }) : content
        const result = masker.maskText(raw, escaped)
        assert.equal(result.hits.length, 1)
        assert.equal(result.hits[0]?.kind, 'API_KEY')
        assert.equal(result.hits[0]?.action, action)
        assert.equal(result.text, raw, 'the request layer applies the recorded action')
        assert.ok(!JSON.stringify(result.hits).includes(API_KEY))
      }
    }
  }
})

test('a Unicode-escaped opening quote keeps its syntax and the kind of plain text', () => {
  const backslash = String.fromCharCode(92)
  const quote = `${backslash}u0022`
  const relativeRaw = `{"command":"tokens=${quote}${TOKENS}${quote}"}`
  const relative = setup().masker.maskText(relativeRaw, true)
  assert.equal(relative.n, 0)
  assert.equal(relative.text, relativeRaw)

  const secretRaw = `{"command":"password=${quote}${API_KEY}${quote}"}`
  const secret = setup().masker.maskText(secretRaw, true)
  const plain = setup().masker.maskText(`password="${API_KEY}"`)
  assert.equal(secret.n, 1)
  assert.equal(secret.hits[0]?.kind, 'API_KEY')
  assert.equal(secret.hits[0]?.kind, plain.hits[0]?.kind)
  assert.equal(JSON.parse(secret.text).command.startsWith('password="'), true)
  assert.equal(JSON.parse(secret.text).command.endsWith('"'), true)
  assert.equal(secret.text.includes(quote), true)
  assert.ok(!secret.text.includes(API_KEY))
})

test('slash credentials and vendor keys still mask; words and known values override file exclusions', () => {
  for (const shape of [false, true]) {
    const { masker, table } = setup(shape)
    for (const value of [SECRET, SECRET + '=', SECRET + '.opaque']) {
      const result = masker.maskText(`api_key="${value}"`)
      assert.equal(result.n, 1)
      assert.ok(!result.text.includes(value))
      assert.equal(table.get(result.hits[0]?.placeholder ?? ''), value)
      assert.ok(!JSON.stringify(result.hits).includes(value))
    }
    const vendor = masker.maskText(`api_key="models/${API_KEY}.txt"`)
    assert.ok(vendor.hits.some((hit) => hit.kind === 'API_KEY'))
    assert.ok(!vendor.text.includes(API_KEY))
    const known = masker.placeholder('SECRET', TOKENS)
    const result = masker.maskText(`tokens="${TOKENS}"`)
    assert.equal(result.text, `tokens="${known}"`)
    assert.equal(result.hits[0]?.by, 'known')
    const words = new Masker(randomBytes(32), new ValueTable(5000), { ...OPTIONS, words: [TOKENS], shape })
    const word = words.maskText(`tokens="${TOKENS}"`)
    assert.equal(word.n, 1)
    assert.equal(word.hits[0]?.kind, 'TERM')
    assert.ok(!word.text.includes(TOKENS))
  }
})

test('a credential starting with a literal quote does not inherit a file-path exemption', () => {
  const quote = String.fromCharCode(34)
  const short = ['B4n', 'QtL9'].join('')
  const pathShaped = ['V9kLm3AbR8tXq6Fs', 'x.json'].join('/')
  for (const shape of [false, true]) {
    for (const value of [short, pathShaped]) {
      const { masker } = setup(shape)
      const raw = JSON.stringify({ password: quote + value })
      const result = masker.maskText(raw, true)
      assert.equal(result.n, 1)
      assert.ok(!result.text.includes(value))
      assert.doesNotThrow(() => JSON.parse(result.text))
      for (const intercept of ['dispatcher', 'stream'] as const) {
        const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, intercept, shape }))
        let sent: string
        if (intercept === 'stream') {
          const request: WireRequest = { provider: 'fixture', messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'fixture', arguments: raw }] }] }
          const outcome = maskStructuredRequest(engine, request, 'fixture', undefined, 'chat')
          sent = JSON.stringify(outcome.request)
          outcome.finish()
        } else {
          const request = JSON.stringify({ model: 'fixture', messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'fixture', arguments: raw } }] }] })
          const outcome = engine.maskRequest(request, { host: 'api.fixture.invalid', path: '/v1/chat/completions' })
          assert.ok(outcome)
          sent = outcome.text
          outcome.finish()
        }
        assert.ok(!sent.includes(value))
        assert.equal(engine.records.recent()[0]?.n, 1)
        assert.ok(!JSON.stringify(engine.records.recent()).includes(value))
      }
    }
  }
})

test('both interception paths preserve Python tool arguments but mask adjacent credentials safely', () => {
  for (const shape of [false, true]) {
    for (const intercept of ['dispatcher', 'stream'] as const) {
      const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, shape, intercept, restoreLog: true }))
      const code = `from_sense_voice(model="${MODEL}", tokens="${TOKENS}")\napi_key="${SECRET}"`
      const args = JSON.stringify({ command: code })
      let sent: string
      if (intercept === 'stream') {
        const request: WireRequest = { provider: 'fixture', sessionId: 'fixture', messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'bash', arguments: args }] }] }
        const outcome = maskStructuredRequest(engine, request, 'fixture', 'fixture', 'chat')
        sent = JSON.stringify(outcome.request)
        assert.equal(JSON.stringify(request).includes(SECRET), true, 'the original request is not mutated')
        outcome.finish()
      } else {
        const request = JSON.stringify({ model: 'fixture', messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'bash', arguments: args } }] }] })
        const outcome = engine.maskRequest(request, { host: 'api.fixture.invalid', path: '/v1/chat/completions', session: 'fixture' })
        assert.ok(outcome)
        sent = outcome.text
        outcome.finish()
      }
      assert.ok(sent.includes(TOKENS) && sent.includes(MODEL))
      assert.ok(!sent.includes(SECRET))
      const record = engine.records.recent()[0]
      assert.ok(record)
      assert.equal(record.n, 1)
      assert.equal(record.values.length, 1)
      assert.equal(record.values[0]?.len, SECRET.length)
      assert.ok(!JSON.stringify({ record, stats: engine.records.stats() }).includes(SECRET))
    }
  }
})
