import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { ValueTable } from '../src/redact/known.ts'
import { Masker, type MaskOptions } from '../src/redact/mask.ts'
import { Restorer } from '../src/redact/restore.ts'

const BDUSS = 'VZlZ2FrR0RqT1dVc' + 'G9yUk1hT3B-dGtXT2s'
const STOKEN = '8f3c2a1b9d7e' + '6f5a4b3c2d1e0f9a8b7c'
const SID = 's%3AqJ9xK2' + 'mP4nR8tV.abc'
const JWT = 'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'

const base: MaskOptions = { secrets: true, protectEnvBlock: true, protectTools: true }

function setup(options: Partial<MaskOptions> = {}) {
  const table = new ValueTable(5000)
  return { table, masker: new Masker(randomBytes(32), table, { ...base, ...options }), restorer: new Restorer(table) }
}

const PHX = '\u27e6DSH_REDACTED:COOKIE_[a-z2-7]{8}\u27e7'
const PH = new RegExp(PHX, 'g')

function check(text: string, values: string[], options: Partial<MaskOptions> = {}) {
  const { masker, restorer } = setup(options)
  const out = masker.maskText(text)
  for (const v of values) assert.ok(!out.text.includes(v), `${v} left in ${out.text}`)
  assert.equal(out.text.match(PH)?.length ?? 0, values.length, out.text)
  assert.equal(restorer.restoreText(out.text), text, 'restored byte for byte')
  return out
}

test('a Cookie: header masks each value and keeps each name', () => {
  const out = check(`Cookie: BDUSS=${BDUSS}; lang=zh-CN; STOKEN=${STOKEN}`, [BDUSS, STOKEN])
  assert.match(out.text, new RegExp('^Cookie: BDUSS=' + PHX + '; lang=zh-CN; STOKEN=' + PHX))
  assert.deepEqual(out.hits.map((h) => h.head), ['BDUSS', 'STOKEN'])
  check(`curl -H 'cookie: a_session=${STOKEN}' https://x.cn`, [STOKEN])
})

test('Set-Cookie masks its first pair only', () => {
  const out = check(`Set-Cookie: sid=${STOKEN}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; SameSite=Lax`, [STOKEN])
  assert.ok(out.text.includes('Path=/; Expires=Wed'))
})

test('curl -b masks pairs; a cookie file’s name is left', () => {
  check(`curl -b 'uid=${STOKEN}; theme=darkmode1' https://x.cn`, [STOKEN])
  check(`curl --cookie "sess=${STOKEN}" https://x.cn`, [STOKEN])
  check('curl -b cookies.txt https://x.cn', [])
})

test('cookies.txt masks the seventh column', () => {
  const txt = `# Netscape HTTP Cookie File\n.baidu.com\tTRUE\t/\tFALSE\t1924905600\tBDUSS\t${BDUSS}\n.x.cn\tTRUE\t/\tTRUE\t0\tlang\tzh-CN-long\n`
  const out = check(txt, [BDUSS])
  assert.ok(out.text.includes('\t1924905600\tBDUSS\t⟦DSH_REDACTED:COOKIE_'))
})

test('a cookie object written as a dict masks its value; its own fields stay', () => {
  // a Playwright storageState / HAR object: domain, path and expires are the object's fields, no cookies (docs/adr/0010)
  const text = `cookie={"name":"sess","value":"${SID}","domain":"example.test","path":"/","expires":"Wed, 21 Oct 2026 07:28:00 GMT","httpOnly":true}`
  const out = check(text, [SID])
  assert.ok(out.text.includes('"domain":"example.test"') && out.text.includes('"expires":"Wed, 21 Oct 2026 07:28:00 GMT"'), out.text)
  assert.deepEqual(out.hits.map((h) => h.head), ['sess'])
})

test('a code sample building a cookie leaves its fields and the JSON after it', () => {
  // the values are variables, and a field of an object is no cookie however it is named
  const { masker } = setup()
  const text = 'cookie={\\"name\\":name,\\"value\\":value 209:{"key":1,"time":"2030-01-01T00:00:00.000Z"}'
  assert.equal(masker.maskText(text).n, 0)
})

test('an unclosed cookie object masks nothing: a diff’s brace is no cookie dict', () => {
  // a patch hunk opens COOKIE_FAILURE_CODES and shows no `}`; its 4 KB window
  // ran through the code after it, and a pair there once became a cookie value
  // that the value table then masked wherever it appeared (docs/adr/0010)
  let text = 'const COOKIE_FAILURE_CODES = {\n'
  while (text.length < 4200) text += `  'code${text.length}': 'value${text.length}',\n`
  text += "\n... next hunk ...\nsetSource(kind === 'panel' ? 'panel' : 'deploy')\n"
  const { masker, table } = setup()
  const out = masker.maskText(text)
  assert.equal(out.n, 0)
  assert.equal(table.size, 0)
  assert.ok(out.text.includes("'panel' : 'deploy'"), out.text.slice(-120))
})

test('a dict of cookies masks a value with a brace in it', () => {
  const v = 'ab}cd8f9g0h1'
  check(`cookies={"sess": "${v}"}`, [v])
})

test('a COOKIE_* constant holding error codes is not a cookie dict', () => {
  // COOKIE_NAME_FAILURE_CODES and COOKIE_SECURE_FAILURE_CODES close within the
  // window but name error-code maps, not cookies; their values once entered
  // the value table and spread as known hits (docs/adr/0010)
  const text = [
    'const COOKIE_NAME_FAILURE_CODES = {',
    "  'unauthorized': 'unauthorized',",
    "  'otp-required': 'otp-required',",
    "  'storage-failed': 'storage-failed',",
    '}',
    'const COOKIE_SECURE_FAILURE_CODES = {',
    "  'cookie-requires-tls': 'cookie-requires-tls',",
    "  'cookie-name-change': 'cookie-name-change',",
    '}',
    'const COOKIE_ATTRIBUTES = { "Path": "/static-assets", "SameSite": "Lax-allow-long" }',
  ].join('\n')
  const { masker, table } = setup()
  const out = masker.maskText(text)
  assert.equal(out.n, 0, out.text)
  assert.equal(table.size, 0)
})

test('a cookie container field keeps its dict masked', () => {
  // cookie/cookies immediately followed by a closed container word is a cookie dict
  const v = 'sess-value-1234'
  for (const name of ['cookieJar', 'cookieStore', 'cookieDict', 'cookieMap', 'cookieValues', 'cookiePairs', 'cookieHeader', 'cookieHeaders', 'cookieBag', 'cookieCache', 'myCookieJar']) {
    check(`${name}={"sess": "${v}"}`, [v])
  }
})

test('a cookie field that is not a cookie container is not a cookie dict', () => {
  // the remaining trade-off recorded in docs/adr/0010
  const v = 'sess-value-1234'
  for (const name of ['cookieValue', 'cookieString', 'cookie_name', 'COOKIE_NAME_HEADER', 'COOKIE_NAME_FAILURE_CODES', 'COOKIE_ATTRIBUTES', 'COOKIE_HEADER', 'COOKIE_STORE', 'COOKIE_JAR']) {
    const { masker, table } = setup()
    const out = masker.maskText(`${name}={"sess": "${v}"}`)
    assert.equal(out.n, 0, `${name}: ${out.text}`)
    assert.equal(table.size, 0)
  }
})

test('a storageState cookie object masks its value; domain, path and expires stay', () => {
  const state = JSON.stringify({ cookies: [{ name: 'connect.sid', value: SID, domain: '.x.cn', path: '/', expires: 1924905600, httpOnly: true }] }, null, 2)
  const out = check(state, [SID])
  assert.ok(out.text.includes('"domain": ".x.cn"') && out.text.includes('"expires": 1924905600'))
  // a HAR header object is a Cookie: line
  check(JSON.stringify({ name: 'Cookie', value: `BDUSS=${BDUSS}; lang=zh` }), [BDUSS])
})

test('code and config naming a cookie are split pair by pair', () => {
  check(`headers = {"Cookie": "BDUSS=${BDUSS}; STOKEN=${STOKEN}"}`, [BDUSS, STOKEN])
  check(`cookies={"BDUSS": "${BDUSS}", "lang": "zh-CN"}`, [BDUSS])
  check(`setCookie: "sess=${STOKEN}"`, [STOKEN])
  check(`myCookie={"sess": "${STOKEN}"}`, [STOKEN])
  check(`document.cookie = "token_x=${STOKEN}"`, [STOKEN])
  check(`BAIDU_COOKIE=BDUSS=${BDUSS}`, [BDUSS])
})

test('a listed cookie is masked anywhere, a short value or a kept name never', () => {
  check(`https://x.cn/cb?BDUSS=${BDUSS}&from=web`, [BDUSS])
  check(`__Secure-next-auth.session-token=${STOKEN}`, [STOKEN])
  check('Cookie: lang=zh; _gat=1; theme=dark-mode-long', [])
  check(`Cookie: mine=${STOKEN}`, [], { cookies: { keep: ['mine'] } })
  check(`MY_SSO=${STOKEN}`, [STOKEN], { cookies: { names: ['MY_SSO'] } })
})

test('a JWT cookie value is one COOKIE placeholder, not a TOKEN inside it', () => {
  const { masker } = setup()
  const out = masker.maskText(`Cookie: auth=${JWT}`)
  assert.equal(out.n, 1)
  assert.match(out.text, new RegExp('^Cookie: auth=' + PHX))
})

test('a masked cookie value becomes known', () => {
  const { masker } = setup()
  masker.maskText(`Cookie: BDUSS=${BDUSS}`)
  const out = masker.maskText(`log line ${BDUSS} seen`)
  assert.equal(out.n, 1)
  assert.equal(out.hits[0]?.by, 'known')
})

test('secrets off masks no cookie', () => {
  check(`Cookie: BDUSS=${BDUSS}`, [], { secrets: false })
})

test('a value with a JSON escape the text kept is masked whole, not cut at the backslash', () => {
  const text = 'Cookie: BDUSS=abc\\u003cdefghijklmnop; lang=zh-CN'
  const { masker, restorer } = setup()
  const out = masker.maskText(text)
  assert.match(out.text, new RegExp('BDUSS=' + PHX + '; lang=zh-CN'))
  assert.equal(restorer.restoreText(out.text), text)
})
