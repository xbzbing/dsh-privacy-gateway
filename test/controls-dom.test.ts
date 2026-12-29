import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement as h, useState } from 'react'
import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true, url: 'http://localhost/' })
const { window } = dom
window.matchMedia = ((query: string) => ({
  matches: true,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia

const globals = globalThis as typeof globalThis & Record<string, unknown>
for (const key of [
  'window',
  'document',
  'navigator',
  'Node',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLInputElement',
  'HTMLIFrameElement',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'PointerEvent',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'getComputedStyle',
]) {
  const value = (window as unknown as Record<string, unknown>)[key]
  if (value === undefined) continue
  const bound = key === 'requestAnimationFrame' || key === 'cancelAnimationFrame' || key === 'getComputedStyle' ? (value as (...args: unknown[]) => unknown).bind(window) : value
  Object.defineProperty(globalThis, key, { value: bound, configurable: true, writable: true })
}
;(globals as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { createRoot } = await import('react-dom/client')
const { HoverCard, Menu, RiskConfirmation, SegmentedControl, SegmentedTabs } = await import('../src/client/controls.ts')

const roots: Root[] = []

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount()
  })
  document.body.innerHTML = ''
})

function mount(node: ReactNode): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(node))
  return { container, root }
}

async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

function pointer(target: EventTarget, type: string, init: PointerEventInit = {}): void {
  target.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse', ...init }))
}

function key(target: EventTarget, type: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new window.KeyboardEvent('keydown', { key: type, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function HoverExample(props: { disabled?: boolean }) {
  return h(HoverCard, {
    anchor: h('button', { id: 'hover-anchor', type: 'button' }, 'Hint'),
    content: h('span', { id: 'hover-body' }, 'Explanation'),
    disabled: props.disabled === true,
  })
}

test('HoverCard opens after its dwell, survives card-to-anchor moves, and hides after leaving', async () => {
  mount(h(HoverExample, {}))
  const anchor = document.getElementById('hover-anchor') as HTMLButtonElement
  const hover = anchor.closest('.pgw-hover') as HTMLElement
  assert.ok(document.querySelector('.pgw-hover__card') === null)

  act(() => pointer(hover, 'pointerover'))
  await wait(250)
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'dwell has not elapsed yet')
  await wait(300)
  const card = document.querySelector('.pgw-hover__card') as HTMLElement | null
  assert.ok(card, 'card opens after 500ms')
  assert.match(card.textContent ?? '', /Explanation/)

  act(() => {
    pointer(card, 'pointerout', { relatedTarget: anchor })
    pointer(anchor, 'pointerover', { relatedTarget: card })
  })
  await wait(260)
  assert.ok(document.querySelector('.pgw-hover__card'), 'moving from the card back to the anchor does not arm a hide')

  act(() => pointer(anchor, 'pointerout', { relatedTarget: document.body }))
  await wait(260)
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'leaving the anchor hides after the pointer grace')
})

test('HoverCard ignores presses inside the card and closes on an anchor press', async () => {
  mount(h(HoverExample, {}))
  const anchor = document.getElementById('hover-anchor') as HTMLButtonElement
  const hover = anchor.closest('.pgw-hover') as HTMLElement
  act(() => pointer(hover, 'pointerover'))
  await wait(520)
  const card = document.querySelector('.pgw-hover__card') as HTMLElement

  act(() => {
    pointer(card, 'pointerdown')
    card.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await wait(220)
  assert.ok(document.querySelector('.pgw-hover__card'), 'clicking or selecting text inside the card keeps it open')

  act(() => pointer(anchor, 'pointerdown'))
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'pressing the anchor dismisses the card')
})

test('HoverCard closes when an ancestor becomes hidden', async () => {
  mount(h('div', { id: 'hover-panel' }, h(HoverExample, {})))
  const anchor = document.getElementById('hover-anchor') as HTMLButtonElement
  const hover = anchor.closest('.pgw-hover') as HTMLElement
  act(() => pointer(hover, 'pointerover'))
  await wait(520)
  assert.ok(document.querySelector('.pgw-hover__card'))

  const panel = document.getElementById('hover-panel') as HTMLDivElement
  act(() => {
    panel.hidden = true
  })
  await wait(10)
  assert.ok(document.querySelector('.pgw-hover__card') === null)
})

test('HoverCard re-arms its dwell only when the pointer never pressed the anchor', async () => {
  const { root } = mount(h(HoverExample, {}))
  const anchor = document.getElementById('hover-anchor') as HTMLButtonElement
  const hover = anchor.closest('.pgw-hover') as HTMLElement
  act(() => pointer(hover, 'pointerover'))
  await wait(520)
  assert.ok(document.querySelector('.pgw-hover__card'))

  act(() => root.render(h(HoverExample, { disabled: true })))
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'disabling closes the open card')
  act(() => root.render(h(HoverExample, { disabled: false })))
  await wait(250)
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'a fresh dwell starts instead of opening at once')
  await wait(300)
  assert.ok(document.querySelector('.pgw-hover__card'), 'the card returns after the restarted dwell')

  act(() => pointer(anchor, 'pointerdown'))
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'pressing the anchor dismisses the card')
  act(() => root.render(h(HoverExample, { disabled: true })))
  act(() => root.render(h(HoverExample, { disabled: false })))
  await wait(560)
  assert.ok(document.querySelector('.pgw-hover__card') === null, 'the anchor press cleared the stale hover state')
})

function MenuExample(props: { onSelect?: (id: string) => void }) {
  const [open, setOpen] = useState(true)
  return h(Menu, {
    open,
    onClose: () => setOpen(false),
    onSelect: (id) => {
      props.onSelect?.(id)
      setOpen(false)
    },
    anchor: h('button', { id: 'menu-trigger', type: 'button' }, 'Open'),
    items: [
      { id: 'alpha', label: 'Alpha' },
      { id: 'beta', label: 'Beta', disabled: true },
      { id: 'gamma', label: 'Gamma' },
    ],
  })
}

test('Menu enters with Tab, walks enabled rows, and closes with Shift+Tab returning focus', () => {
  mount(h(MenuExample))
  const trigger = document.getElementById('menu-trigger') as HTMLButtonElement
  const rows = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
  assert.equal(rows().length, 3)
  trigger.focus()

  act(() => key(trigger, 'Tab'))
  assert.ok(document.activeElement === rows()[0])

  act(() => key(document.activeElement as Element, 'ArrowDown'))
  assert.ok(document.activeElement === rows()[2], 'disabled row is skipped')
  act(() => key(document.activeElement as Element, 'ArrowUp'))
  assert.ok(document.activeElement === rows()[0])
  act(() => key(document.activeElement as Element, 'End'))
  assert.ok(document.activeElement === rows()[2])
  act(() => key(document.activeElement as Element, 'Home'))
  assert.ok(document.activeElement === rows()[0])

  act(() => key(document.activeElement as Element, 'Tab', { shiftKey: true }))
  assert.ok(document.querySelector('[role="menu"]') === null)
  assert.ok(document.activeElement === trigger)
})

test('Menu activates the focused row with Tab and returns focus after selection', async () => {
  let selected = ''
  mount(h(MenuExample, { onSelect: (id) => { selected = id } }))
  const trigger = document.getElementById('menu-trigger') as HTMLButtonElement
  trigger.focus()
  act(() => key(trigger, 'Tab'))
  act(() => key(document.activeElement as Element, 'Tab'))
  assert.equal(selected, 'alpha')
  await wait(0)
  assert.ok(document.querySelector('[role="menu"]') === null)
  assert.ok(document.activeElement === trigger)
})

test('Menu closes on Escape and on an outside pointer press', () => {
  mount(h(MenuExample))
  const trigger = document.getElementById('menu-trigger') as HTMLButtonElement
  trigger.focus()
  act(() => key(document, 'Escape'))
  assert.ok(document.querySelector('[role="menu"]') === null)
  assert.ok(document.activeElement === trigger)

  mount(h(MenuExample))
  assert.ok(document.querySelector('[role="menu"]'))
  act(() => pointer(document.body, 'pointerdown'))
  assert.ok(document.querySelector('[role="menu"]') === null)
})

function RiskExample(props: { onConfirm?: () => void }) {
  const [open, setOpen] = useState(false)
  const [ack, setAck] = useState(false)
  return h(
    'div',
    null,
    h('button', { id: 'risk-trigger', type: 'button', onClick: () => setOpen(true) }, 'Open'),
    h(RiskConfirmation, {
      open,
      title: 'Clear records',
      description: 'This cannot be undone',
      acknowledgeLabel: 'I understand',
      cancelLabel: 'Cancel',
      closeLabel: 'Close',
      confirmLabel: 'Clear',
      acknowledged: ack,
      onAcknowledgedChange: setAck,
      onCancel: () => setOpen(false),
      onConfirm: () => props.onConfirm?.(),
    }),
  )
}

test('RiskConfirmation focuses the acknowledgement, traps Tab, closes on Escape and restores focus', () => {
  mount(h(RiskExample))
  const trigger = document.getElementById('risk-trigger') as HTMLButtonElement
  trigger.focus()
  act(() => trigger.click())

  const dialog = document.querySelector('[role="dialog"]') as HTMLElement
  assert.ok(dialog)
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  assert.match(document.getElementById(dialog.getAttribute('aria-labelledby') as string)?.textContent ?? '', /Clear records/)
  const input = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement
  assert.ok(input.hasAttribute('data-modal-autofocus'))
  assert.ok(document.activeElement === input)
  const confirm = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Clear') as HTMLButtonElement
  const close = dialog.querySelector('button[aria-label="Close"]') as HTMLButtonElement
  assert.equal(confirm.disabled, true)
  act(() => {
    assert.equal(key(input, 'Escape').defaultPrevented, true)
  })
  assert.ok(document.querySelector('[role="dialog"]') === null, 'Escape closes the dialog')
  assert.ok(document.activeElement === trigger, 'closing restores focus to the invoking control')

  act(() => trigger.click())
  const opened = document.querySelector('[role="dialog"]') as HTMLElement
  const box = opened.querySelector('input[type="checkbox"]') as HTMLInputElement
  const ok = Array.from(opened.querySelectorAll('button')).find((button) => button.textContent === 'Clear') as HTMLButtonElement
  const closeAgain = opened.querySelector('button[aria-label="Close"]') as HTMLButtonElement
  act(() => box.click())
  assert.equal(ok.disabled, false)

  ok.focus()
  act(() => key(ok, 'Tab'))
  assert.ok(document.activeElement === closeAgain, 'Tab wraps from the last control to the first')
  closeAgain.focus()
  act(() => key(closeAgain, 'Tab', { shiftKey: true }))
  assert.ok(document.activeElement === ok, 'Shift+Tab wraps from the first control to the last')
})

test('RiskConfirmation closes from the mask and confirms only when acknowledged', () => {
  let confirmed = 0
  mount(h(RiskExample, { onConfirm: () => { confirmed += 1 } }))
  const trigger = document.getElementById('risk-trigger') as HTMLButtonElement
  trigger.focus()
  act(() => trigger.click())
  const mask = document.querySelector('.pgw-modal__mask') as HTMLElement
  act(() => mask.click())
  assert.ok(document.querySelector('[role="dialog"]') === null)
  assert.ok(document.activeElement === trigger)

  act(() => trigger.click())
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement
  const input = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement
  const confirm = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Clear') as HTMLButtonElement
  assert.equal(confirm.disabled, true)
  act(() => input.click())
  act(() => confirm.click())
  assert.equal(confirmed, 1)
})

function SegmentedExample() {
  const [value, setValue] = useState('today')
  return h(SegmentedControl, {
    id: 'seg',
    label: 'Range',
    value,
    options: [
      { value: 'today', label: 'Today' },
      { value: 'week', label: 'Week' },
    ],
    onChange: setValue,
  })
}

test('SegmentedControl selects the next segment with an arrow key and moves focus with it', () => {
  mount(h(SegmentedExample))
  const tabs = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  assert.equal(tabs()[0]?.tabIndex, 0)
  assert.equal(tabs()[1]?.tabIndex, -1)
  tabs()[0]?.focus()
  act(() => key(tabs()[0] as Element, 'ArrowRight'))
  assert.equal(tabs()[1]?.getAttribute('aria-selected'), 'true')
  assert.ok(document.activeElement === tabs()[1])
})

function TabsExample() {
  const [value, setValue] = useState('records')
  return h(SegmentedTabs, {
    label: 'Logs',
    value,
    onChange: setValue,
    items: [
      { value: 'records', label: 'Records', id: 'tab-records', panelId: 'panel-records' },
      { value: 'outbound', label: 'Outbound', id: 'tab-outbound', panelId: 'panel-outbound' },
    ] as const,
  })
}

test('SegmentedTabs follows arrow keys with focus and changes the selected tab', () => {
  mount(h(TabsExample))
  const tabs = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  tabs()[0]?.focus()
  act(() => key(tabs()[0] as Element, 'ArrowRight'))
  assert.equal(tabs()[1]?.getAttribute('aria-selected'), 'true')
  assert.ok(document.activeElement === tabs()[1])
  act(() => key(tabs()[1] as Element, 'ArrowLeft'))
  assert.equal(tabs()[0]?.getAttribute('aria-selected'), 'true')
  assert.ok(document.activeElement === tabs()[0])
})
