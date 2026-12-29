import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  Button,
  Checkbox,
  HoverCard,
  IconChevronDownOutlineRegular,
  Input,
  Menu,
  RiskConfirmation,
  SegmentedControl,
  SegmentedTabs,
  Switch,
  Tag,
  menuTabDecision,
} from '../src/client/controls.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Every TypeScript source under a directory, so shared modules are covered too. */
function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(path))
    else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files
}

test('the client half loads no Harness Client package', () => {
  for (const file of sourceFiles(join(root, 'src'))) {
    const text = readFileSync(file, 'utf8')
    assert.doesNotMatch(text, /(?:^|\n)\s*(?:import|export)[^\n]*from\s*['"]@deepseek-ai\/dsh-client-/, `${file} imports a Harness Client package`)
    assert.doesNotMatch(text, /(?:^|\n)\s*import\s*['"]@deepseek-ai\/dsh-client-/, `${file} imports a Harness Client package for effect`)
    assert.doesNotMatch(text, /\brequire\s*\(\s*['"]@deepseek-ai\/dsh-client-/, `${file} requires a Harness Client package`)
    assert.doesNotMatch(text, /\bimport\s*\(\s*['"]@deepseek-ai\/dsh-client-/, `${file} dynamically imports a Harness Client package`)
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dsh?: { client?: { inject?: string[] } } }
  // inject entries only order activation; the controls package is no longer needed at all.
  assert.equal(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-primitives'), false)
})

test('the local controls carry their own markup, roles and checked states', () => {
  const button = renderToStaticMarkup(h(Button, { variant: 'primary', size: 'sm' }, 'Save'))
  assert.match(button, /class="pgw-btn pgw-btn--primary pgw-btn--sm"/)
  assert.match(button, /type="button"/)

  const input = renderToStaticMarkup(h(Input, { 'aria-label': 'Add', value: 'x', onChange: () => {} }))
  assert.match(input, /class="pgw-input"/)
  assert.match(input, /class="pgw-input__control"/)
  assert.match(input, /aria-label="Add"/)

  const toggle = renderToStaticMarkup(h(Switch, { checked: true, label: 'Masking', onChange: () => {} }))
  assert.match(toggle, /role="switch"/)
  assert.match(toggle, /aria-checked="true"/)
  assert.match(toggle, /aria-label="Masking"/)

  const checkbox = renderToStaticMarkup(h(Checkbox, { checked: true, label: 'Only changed', onChange: () => {} }))
  assert.match(checkbox, /type="checkbox"/)
  assert.match(checkbox, /checked=""/)
  assert.match(checkbox, /class="pgw-check"/)

  const tag = renderToStaticMarkup(h(Tag, { tone: 'danger' }, 'failed'))
  assert.match(tag, /data-tone="danger"/)

  const segments = renderToStaticMarkup(
    h(SegmentedControl, {
      id: 'pgw-test',
      label: 'Range',
      value: 'today',
      options: [
        { value: 'today', label: 'Today' },
        { value: 'week', label: 'Week' },
      ],
      onChange: () => {},
    }),
  )
  assert.match(segments, /role="tablist"/)
  assert.match(segments, /aria-selected="true"/)
  assert.match(segments, /class="pgw-seg__tab"/)

  const icon = renderToStaticMarkup(h(IconChevronDownOutlineRegular, { size: 10 }))
  assert.match(icon, /aria-hidden="true"/)
  assert.match(icon, /width="10"/)
})

test('the remaining local controls render without a host package', () => {
  const items = [
    { value: 'records', label: 'Records', id: 'tab-records', panelId: 'panel-records' },
    { value: 'outbound', label: 'Outbound', id: 'tab-outbound', panelId: 'panel-outbound' },
  ] as const
  const tabs = renderToStaticMarkup(h(SegmentedTabs, { items, value: 'records', onChange: () => {}, label: 'Logs' }))
  assert.match(tabs, /role="tablist"/)
  assert.match(tabs, /aria-label="Logs"/)
  assert.match(tabs, /aria-controls="panel-records"/)
  assert.match(tabs, /aria-selected="true"/)

  // Closed portal controls render only their in-place part; the portal itself
  // is exercised by the browser, not by the server renderer.
  const menu = renderToStaticMarkup(h(Menu, { open: false, anchor: h('button', null, 'Open'), items: [{ id: 'a', label: 'A' }], onClose: () => {} }))
  assert.match(menu, /class="pgw-menu"/)
  assert.doesNotMatch(menu, /pgw-menu__list/)

  const hover = renderToStaticMarkup(h(HoverCard, { anchor: h('span', null, 'Hint'), content: 'Body' }))
  assert.match(hover, /class="pgw-hover"/)
  assert.doesNotMatch(hover, /pgw-hover__card/)

  const risk = renderToStaticMarkup(
    h(RiskConfirmation, {
      open: false,
      title: 'Reset',
      description: 'Clears kept data',
      acknowledgeLabel: 'I understand',
      cancelLabel: 'Cancel',
      closeLabel: 'Close',
      confirmLabel: 'Reset',
      acknowledged: false,
      onAcknowledgedChange: () => {},
      onCancel: () => {},
      onConfirm: () => {},
    }),
  )
  assert.equal(risk, '')
})

test('Tab enters, activates, or leaves an open menu', () => {
  const decide = (inList: boolean, onAnchor: boolean, options: { shiftKey?: boolean; rowFocused?: boolean } = {}) =>
    menuTabDecision({ inList, onAnchor, shiftKey: options.shiftKey === true, rowFocused: options.rowFocused === true })
  assert.equal(decide(false, true), 'enter-first')
  assert.equal(decide(false, true, { shiftKey: true }), 'close')
  assert.equal(decide(true, false, { rowFocused: true }), 'activate-row')
  assert.equal(decide(true, false), 'none')
  assert.equal(decide(true, false, { shiftKey: true, rowFocused: true }), 'close')
  assert.equal(decide(false, false), 'none')
})
