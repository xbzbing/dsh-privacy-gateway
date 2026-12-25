import assert from 'node:assert/strict'
import test from 'node:test'

import { fileProjector, projectFileResult } from '../src/redact/file-result.ts'

const first = '⟦DSH_REDACTED:TERM_abcdefgh⟧'
const second = '⟦DSH_REDACTED:TERM_ijklmnop⟧'

test('write and edit hide repeated CRLF values after the host normalizes diff inputs to LF', () => {
  const value = 'first line\r\nsecond line'
  const restored = new Map([[value, first]])
  const project = fileProjector(restored)
  restored.clear()
  for (const name of ['write', 'edit']) {
    const lf = value.replaceAll('\r\n', '\n')
    const result = Object.freeze({ path: '/file', before: value, after: `${lf} / ${lf}` })
    assert.deepEqual(projectFileResult(name, result, project), { path: '/file', before: first, after: `${first} / ${first}` })
    assert.equal(result.before, value)
  }
})

test('LF aliases never replace exact forms and file projections preserve case-sensitive changes', () => {
  const pairs: [string, string][] = [['x\r\ny', first], ['x\ny', second]]
  for (const ordered of [pairs, pairs.slice().reverse()]) {
    assert.equal(fileProjector(new Map(ordered))('x\r\ny x\ny'), `${first} ${second}`)
  }
  const project = fileProjector(new Map([['river', first], ['RIVER', second]]))
  assert.deepEqual(projectFileResult('edit', { before: 'river', after: 'RIVER' }, project), { before: first, after: second })
  assert.equal(project('River RIVER river'), `River ${second} ${first}`)
})

test('file projection is literal, longest first and never rewrites an existing or emitted marker', () => {
  const project = fileProjector(new Map([['a', first], ['a.*$', second], ['TERM', first], ['', second]]))
  const result = project(`a.*$a.*$a ${second}`)
  assert.equal(result, `${second}${second}${first} ${second}`)
  assert.equal(project(result), result)
  assert.equal(project(''), '')
  assert.equal(fileProjector(new Map())('abc'), 'abc')
  assert.equal(projectFileResult('write', 'a.*$', project), second)
})

test('write preserves the host operation enum and path even if a custom word matches them', () => {
  for (const operation of ['create', 'update']) {
    const project = fileProjector(new Map([[operation, first]]))
    const value = { path: `/tmp/${operation}`, operation, before: null, after: operation }
    assert.deepEqual(projectFileResult('write', value, project), { ...value, after: first })
  }
})

test('patch results project file text and diagnostics while preserving schema fields and paths', () => {
  const project = fileProjector(new Map([['commit', first], ['completed', second], ['update', first], ['failed', second]]))
  const path = '/tmp/update'
  const change = { path, before: 'commit', after: 'completed' }
  const ok = { index: 0, kind: 'update', path, status: 'completed', patchLine: 1, changes: [change] }
  const failure = { index: 1, kind: 'move', path, destination: '/tmp/commit', status: 'failed', code: 'failed', message: 'failed during update', patchLine: 5 }
  const value = { phase: 'commit', cancelled: false, operations: [ok, failure], affectedPaths: [path] }
  assert.deepEqual(projectFileResult('apply_patch', value, project), {
    ...value,
    operations: [{ ...ok, changes: [{ path, before: first, after: second }] }, { ...failure, message: `${second} during ${first}` }],
  })
  assert.equal(change.after, 'completed')
  assert.equal(failure.message, 'failed during update')
})
