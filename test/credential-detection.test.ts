import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { Masker } from '../src/redact/mask.ts'
import { ValueTable } from '../src/redact/known.ts'
import { defaults } from '../src/config.ts'
import { PrivacyEngine } from '../src/engine.ts'

const VALUE = ['q7F9', 'm2K8', 'r4Z6', 'p1N3'].join('')
const HEX = ['8d3a', '0bc1', 'd90f', '4e72', 'ab51', 'cf23', '981a', 'de45'].join('')
const PW = ['Tr0ub', '4dor&', '3xq'].join('')

function setup() {
  const table = new ValueTable(1000)
  return { table, masker: new Masker(randomBytes(32), table, { secrets: true, protectEnvBlock: true, protectTools: true }) }
}

test('explicit English credential assignments mask the value, not their surrounding prose', () => {
  for (const subject of ['password', 'passwd', 'pwd', 'secret', 'token', 'api_key', 'API Key', 'access key', 'private key', 'credential']) {
    for (const verb of ['is', 'equals']) {
      const { masker, table } = setup()
      const text = `my ${subject} ${verb} ${PW}, keep it private.`
      const result = masker.maskText(text)
      assert.equal(result.n, 1, subject + ' / ' + verb)
      assert.equal(table.get(result.hits[0]!.placeholder), PW)
      assert.equal(result.text, text.replace(PW, result.hits[0]!.placeholder))
      assert.ok(!JSON.stringify(result.hits).includes(PW))
    }
  }
  const { masker } = setup()
  assert.equal(masker.maskText('the token is ' + HEX).n, 1, 'a real opaque hex credential has explicit context')
  const quoted = JSON.stringify({ text: `my password is "${PW}".` })
  const quotedCase = setup()
  const quotedResult = quotedCase.masker.maskText(quoted, true)
  assert.equal(quotedResult.n, 1)
  assert.equal(quotedCase.table.get(quotedResult.hits[0]!.placeholder), PW)
  assert.equal(quotedCase.masker.maskText(PW).hits[0]!.by, 'known')
  const allowed = new Masker(randomBytes(32), new ValueTable(100), { secrets: true, protectEnvBlock: true, protectTools: true, allow: [PW] })
  assert.equal(allowed.maskText(quoted, true).text, quoted)
  for (const value of ['process.env.SECRET', '4.0.0-beta.1', '/Users/dev/private/secrets.txt']) {
    const args = JSON.stringify({ text: `my password is "${value}".` })
    assert.equal(setup().masker.maskText(args, true).text, args)
  }
  const multiword = 'correct' + 'horse' + 'battery' + 'staple' + ' follows'
  for (const quote of ['"', "'"]) {
    const text = `my password is ${quote}${multiword}${quote}.`
    assert.equal(setup().masker.maskText(text).text, text)
    const nested = JSON.stringify({ text })
    assert.equal(setup().masker.maskText(nested, true).text, nested)
  }
  const engine = new PrivacyEngine(randomBytes(32), defaults, { names: () => ({ title: PW, workspace: PW }) })
  const args = JSON.stringify({ text: `my password is "${PW}".` })
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'save', arguments: args } }] }] })
  engine.maskRequest(body, { session: 's', host: 'api.invalid', path: '/v1/chat/completions' })!.finish()
  assert.ok(!JSON.stringify(engine.records.recent(1)).includes(PW))
  assert.notEqual(engine.auditText(PW), PW)
})

test('English credential prose does not learn status words, names, paths or variable references', () => {
  for (const text of [
    'the password is required',
    'token is undefined',
    'secret is process.env.SECRET',
    'the password is /Users/dev/private/secrets.txt',
    'password is 4.0.0-beta.1',
    'page_token is ' + HEX,
    'projectKey is ' + VALUE,
    'monkey is ' + VALUE,
    'my token is YOUR_API_KEY',
  ]) {
    const { masker, table } = setup()
    assert.equal(masker.maskText(text).text, text)
    assert.equal(table.size, 0)
  }
})

test('scannable Ark and Cloudflare credential prefixes are masked', () => {
  const keys = [
    'ark-' + VALUE,
    ...['cfut_', 'cfat_', 'cfk_', 'cfoat_'].map((prefix) => prefix + VALUE.repeat(3)),
    'v1.0-' + HEX.slice(0, 16) + '-' + HEX.repeat(2),
  ]
  for (const key of keys) {
    const { masker, table } = setup()
    const result = masker.maskText('Use ' + key + ' here.')
    assert.equal(result.n, 1)
    assert.equal(result.hits[0]!.kind, 'API_KEY')
    assert.equal(table.get(result.hits[0]!.placeholder), key)
    const shaped = new Masker(randomBytes(32), new ValueTable(100), { secrets: true, protectEnvBlock: true, protectTools: true, shape: true }).maskText(key)
    assert.ok(shaped.text.startsWith(key.slice(0, key.indexOf('-') + 1) || key.slice(0, key.indexOf('_') + 1)))
  }
  for (const text of ['ark-an-article-about-models', 'cfut_short', 'x' + keys[0], 'cfat_' + VALUE, 'v1.0-2026-release']) {
    assert.equal(setup().masker.maskText(text).n, 0, 'a prefix needs its whole credential shape')
  }
})

test('structure words before KEY name identifiers, not credentials', () => {
  const repo = ['git.acme.dev', 'team-alpha', 'widget-service'].join('/')
  for (const name of ['PROJECT_KEY', 'PUBLIC_KEY', 'ORDER_KEY', 'INDEX_KEY', 'PARTITION_KEY']) {
    const { masker, table } = setup()
    assert.equal(masker.maskText(`${name}="${repo}"`).n, 0, name)
    assert.equal(table.size, 0, name)
    assert.equal(masker.maskText(`see ${repo} please`).n, 0, name)
  }
  // An explicit credential word before the suffix still masks.
  for (const name of ['SERVICE_X_KEY', 'ENCRYPTION_KEY', 'PROJECT_API_KEY']) {
    const { masker } = setup()
    assert.equal(masker.maskText(`${name}="${VALUE}"`).n, 1, name)
  }
})

test('upper-case KEY and PASS fields exclude public and bookkeeping key names', () => {
  for (const name of ['SERVICE_X_KEY', 'DB_PASS', 'APP_KEY', 'ENCRYPTION_KEY']) {
    const { masker, table } = setup()
    const result = masker.maskText(`${name}="${VALUE}"`)
    assert.equal(result.n, 1, name)
    assert.equal(table.get(result.hits[0]!.placeholder), VALUE)
  }
  for (const name of ['PUBLIC_KEY', 'CACHE_KEY', 'SORT_KEY', 'REQUEST_KEY', 'LOOKUP_KEY', 'KEY_PATH', 'SERVICE_X_key']) {
    const text = `${name}="${VALUE}"`
    assert.equal(setup().masker.maskText(text).text, text, name)
  }
  assert.equal(setup().masker.maskText('X-Auth-Key: "' + HEX + '"').n, 1)
  assert.equal(setup().masker.maskText('X-Auth-User-Service-Key=' + VALUE).n, 1)
})

test('a Cloudflare tunnel token needs the expected decoded credential fields', () => {
  const token = Buffer.from(JSON.stringify({ a: HEX, t: '8dcef036-4703-478c-90be-62e79b0716aa', s: Buffer.from(VALUE).toString('base64') })).toString('base64')
  const result = setup().masker.maskText(token)
  assert.equal(result.n, 1)
  assert.equal(result.hits[0]!.kind, 'TOKEN')
  const ordinary = Buffer.from(JSON.stringify({ a: 'account', title: 'ordinary document', summary: VALUE.repeat(4) })).toString('base64')
  assert.equal(setup().masker.maskText(ordinary).n, 0)
})

test('dense English markers and oversized new-prefix candidates have bounded work', () => {
  const { masker } = setup()
  const text = ('token is short password equals required ' + 'cfut_' + 'a'.repeat(1500) + ' ').repeat(1000)
  const start = performance.now()
  masker.maskText(text)
  assert.ok(performance.now() - start < 1000)
})
