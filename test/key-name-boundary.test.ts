import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { defaults } from '../src/config.ts'
import { PrivacyEngine } from '../src/engine.ts'
import { ValueTable } from '../src/redact/known.ts'
import { Masker } from '../src/redact/mask.ts'

const REPO = ['github.com', 'xbzbing', 'dsh-git-panel'].join('/')
const URL = 'https://' + REPO + '/issues/175'
const OPAQUE = ['q7F9', 'm2K8', 'r4Z6', 'p1N3'].join('')
const VENDOR_KEY = 'ghp_' + ['aQ7fK2mZx9Rt', 'L4wVb8Nc1Ys6', 'Hd3Tj5Ug0Pl9'].join('')

function setup(shape = false) {
  const table = new ValueTable(100)
  const masker = new Masker(randomBytes(32), table, { secrets: true, protectEnvBlock: true, protectTools: true, shape })
  return { table, masker }
}

test('bare key before a Chinese separator does not match an identifier suffix', () => {
  for (const name of ['projectKey', 'monkey', 'hockey', 'lookup_key', 'lookup-key', 'lookup.key', 'projectKEY', '2key']) {
    for (const separator of ['：', '为', '為', '是']) {
      for (const quote of ['', '"', "'"]) {
        const text = `${quote}${name}${quote}${separator}${quote}${REPO}${quote}`
        const { masker, table } = setup()
        assert.equal(masker.maskText(text).text, text, `${name} / ${separator} / ${quote}`)
        assert.equal(table.size, 0)
      }
    }
  }
})

test('projectKey text in nested JSON tool arguments does not seed known values', () => {
  const { masker, table } = setup()
  const args = JSON.stringify({ text: `本次 projectKey："${REPO}"；核对活动。` })
  assert.equal(masker.maskText(args, true).text, args)
  assert.equal(table.size, 0)
  assert.equal(masker.maskText(URL).text, URL)
})

test('project identifiers do not contaminate later requests in another session or route', () => {
  for (const shape of [false, true]) {
    const engine = new PrivacyEngine(randomBytes(32), { ...defaults, shape, recordContext: true })
    const chat = (content: string) => JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] })
    const seed = chat(`本次 projectKey："${REPO}"；核对活动。`)
    const first = engine.maskRequest(seed, { host: 'first.invalid', path: '/v1/chat/completions', session: 'review-session' })
    assert.ok(first)
    assert.equal(first.text, seed)
    first.finish()
    const later = chat(`Analyze issue ${URL}`)
    const second = engine.maskRequest(later, { host: 'second.invalid', path: '/v1/chat/completions', session: 'issue-session' })
    assert.ok(second)
    assert.equal(second.text, later)
    second.finish()
    assert.equal(engine.maskStructuredText(`Analyze issue ${URL}`), null)
  }
})

test('standalone key and explicit credential names keep masking before Chinese separators', () => {
  for (const name of ['key', 'KEY', 'apiKey', 'API_KEY', 'api-key', 'API Key', 'accessKey', 'privateKey', 'secretKey', 'secret_key', 'secret-key', 'secret key', 'clientSecretKey', 'tokenKey', 'sessionTokenKey', 'passwordKey', 'passwd_key', 'pwd-key', 'credentialKey', 'secretEncryptionKey', 'tokenSigningKey', 'passwordDerivedKey', 'credentialSigningKey', 'token', 'password', '密钥']) {
    for (const separator of ['：', '为', '為', '是']) {
      const { masker, table } = setup()
      const out = masker.maskText(`本次 ${name}${separator}"${OPAQUE}"`)
      assert.equal(out.n, 1, `${name} / ${separator}`)
      assert.equal(table.get(out.hits[0]!.placeholder), OPAQUE)
      assert.ok(!out.text.includes(OPAQUE))
      assert.ok(!JSON.stringify(out.hits).includes(OPAQUE))
    }
  }
  for (const quote of ['"', "'", '\\"']) {
    const { masker } = setup()
    assert.equal(masker.maskText(`${quote}key${quote}：${quote}${OPAQUE}${quote}`).n, 1)
  }
})

test('vendor keys, URL passwords, custom words and genuinely known values are not exempted', () => {
  const { masker, table } = setup()
  const vendor = masker.maskText(`projectKey："${VENDOR_KEY}"`)
  assert.equal(vendor.n, 1)
  assert.equal(vendor.hits[0]!.kind, 'API_KEY')
  assert.equal(table.get(vendor.hits[0]!.placeholder), VENDOR_KEY)
  assert.equal(masker.maskText('https://' + REPO + '/?token=' + VENDOR_KEY).n, 1)
  const password = masker.maskText('https://alice:' + OPAQUE + '@github.com/o/r')
  assert.equal(password.n, 1)
  assert.equal(password.hits[0]!.kind, 'PASSWORD')
  const known = setup()
  known.masker.maskText('token："' + REPO + '"')
  const later = known.masker.maskText(URL)
  assert.equal(later.n, 1)
  assert.equal(later.hits[0]!.by, 'known')
  const words = new Masker(randomBytes(32), new ValueTable(100), { secrets: true, protectEnvBlock: true, protectTools: true, words: [REPO] })
  assert.equal(words.maskText(URL).hits[0]!.by, 'word')
})
