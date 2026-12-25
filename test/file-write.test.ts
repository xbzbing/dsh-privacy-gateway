import assert from 'node:assert/strict'
import test from 'node:test'

import { prepareFileWrite } from '../src/redact/file-write.ts'
import { ValueTable } from '../src/redact/known.ts'
import { format, NAMESPACE } from '../src/redact/placeholder.ts'

const tag = format('TERM', 'abcdefgh', NAMESPACE)

function prepare(name: string, args: Record<string, string>, value = 'river') {
  const table = new ValueTable(10)
  table.put(tag, 'TERM', value)
  table.noteMasked('s', tag)
  return prepareFileWrite(table, 's', name, args, 'block', () => assert.fail('unexpected warning'))
}

test('a damaged file marker refuses the entire write, alone or beside a valid placeholder', () => {
  for (const partial of [
    '⟦DSH_REDACTED', '⟦DSH_REDACT', '⟦DSH', '⟦EGRESS_', '⟦egress_redacted', '⟦ DSH_REDACTED ⟧',
    tag.replace(':', '：'), tag.replace('DSH', 'EGRESS').replace(':', '：'), tag.slice(1, -1),
    tag.slice(1, -1).replace(':', '：'), tag.slice(0, -1),
    String.raw`{"title":"\u27e6DSH_REDACTED:TERM_abcdefgh\u27E7"}`,
    String.raw`\u27E6\u0044SH_REDACTED`, String.raw`⟦D\u0053H_REDACTED:TERM_abcdefgh⟧`,
  ]) {
    for (const content of [partial, `${tag} ${partial}`, `${partial}\n${tag}`, `${partial}${tag}`]) {
      assert.throws(() => prepare('write', { content }), /marker|substitution/i)
    }
    assert.throws(() => prepare('edit', { old_string: tag, new_string: partial }), /marker|substitution/i)
    assert.throws(() => prepare('apply_patch', { input: `-${tag}\n+${partial}` }), /marker|substitution/i)
  }
})

test('ordinary words, unrelated brackets and mentions of the namespace pass unchanged', () => {
  for (const content of ['⟦example⟧', '⟦DSH_SETTING⟧', 'DSH_REDACTED', 'EGRESS_REDACTED', 'Use the DSH_REDACTED: prefix', String.raw`\u4f60\u597d`]) {
    assert.equal(prepare('write', { content }), undefined)
    assert.equal(prepare('write', { content: `${content} ${tag}` })?.args.content, `${content} river`)
  }
})

test('Markdown emphasis is patch context, including when restoration creates the stars', () => {
  const input = `*** Begin Patch\r\n*** Update File: a.md\r\n@@\r\n ***${tag}***\r\n-old ${tag}\r\n+new ${tag}\r\n*** End Patch`
  assert.equal(prepare('apply_patch', { input })?.args.input, input.replaceAll(tag, 'river'))
  const line = ` ${tag}`
  assert.equal(prepare('apply_patch', { input: line }, '***bold***')?.args.input, ' ***bold***')
})

test('patch directives cannot carry a marker or be introduced by a replacement', () => {
  for (const directive of ['*** Add File: ', '*** Delete File: ', '*** Update File: ', '*** Move to: ', '*** Environment ID: ']) {
    for (const indent of ['', ' ', ' \t', ' \u0085']) {
      assert.throws(() => prepare('apply_patch', { input: `${indent}${directive}${tag}` }), /patch/i)
    }
    assert.throws(() => prepare('apply_patch', { input: ` ${tag}` }, `${directive}a`), /patch/i)
  }
  for (const value of ['*** Begin Patch', '*** End of File', '*** End Patch']) {
    assert.throws(() => prepare('apply_patch', { input: `+${tag}\n ${tag}` }, value), /patch/i)
  }
  assert.throws(() => prepare('apply_patch', { input: ` *** ${tag} File: a` }, 'Update'), /patch/i)
  assert.throws(() => prepare('apply_patch', { input: `@@ ${tag}` }), /patch/i)
  assert.throws(() => prepare('write', { file_path: tag, content: 'test' }), /outside file content/i)
})
