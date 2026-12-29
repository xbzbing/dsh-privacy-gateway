/**
 * The Web page's controls, implemented by this plugin.
 *
 * The host's plugin contract forbids plugins from loading
 * `@deepseek-ai/dsh-client-ui-primitives` (or any other Harness Client package)
 * as a module: those packages change between releases and a throwing import
 * would blank the whole slot. The markup and interactions below copy what this
 * plugin needs from the host primitives, the classes are renamed under the
 * plugin's `pgw-` prefix, and colours come from the host's `--dsw-*` theme
 * tokens. Nothing here imports a Harness Client package.
 */
import { createElement as h, useCallback, useEffect, useLayoutEffect, useId, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'

function cx(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

interface IconProps {
  size?: number
  className?: string
}

function strokeIcon(paths: readonly string[], viewBox: string, defaultSize: number) {
  return function Icon(props: IconProps): ReactNode {
    const size = props.size ?? defaultSize
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox,
        className: props.className,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1,
        'aria-hidden': true,
        focusable: 'false',
      },
      ...paths.map((d) => h('path', { key: d, d, vectorEffect: 'non-scaling-stroke' })),
    )
  }
}

export const IconCheckOutlineRegular = strokeIcon(['M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4'], '0 0 16 16', 16)
export const IconChevronDownOutlineRegular = strokeIcon(['M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6'], '1 1 14 14', 14)
export const IconChevronLeftOutlineRegular = strokeIcon(['M10 4L6.70711 7.29289C6.31658 7.68342 6.31658 8.31658 6.70711 8.70711L10 12'], '1 1 14 14', 14)
export const IconChevronRightOutlineRegular = strokeIcon(['M6 12L9.29289 8.70711C9.68342 8.31658 9.68342 7.68342 9.29289 7.29289L6 4'], '1 1 14 14', 14)
export const IconCloseOutlineRegular = strokeIcon(['M2.5 2.5L13.5 13.5', 'M13.5 2.5L2.5 13.5'], '0 0 16 16', 16)
export const IconRefreshOutlineRegular = strokeIcon(
  [
    'M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1',
    'M14.4999 1.5V5.1H10.8999',
  ],
  '0 0 16 16',
  16,
)
export const IconTrashOutlineRegular = strokeIcon(
  [
    'M1.28149 3.88831H14.7187',
    'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833',
    'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831',
    'M6.44946 6.98926V11.1238',
    'M9.55054 6.98926V11.1238',
  ],
  '0 0 16 16',
  16,
)
export const IconWarningOutlineRegular = strokeIcon(
  [
    'M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z',
    'M8 4.29199V9.79199',
    'M8 10.708V11.708',
  ],
  '0 0 16 16',
  16,
)

export function IconInfoOutlineRegular(props: IconProps): ReactNode {
  const size = props.size ?? 14
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      className: props.className,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1,
      'aria-hidden': true,
      focusable: 'false',
    },
    h('circle', { cx: 8, cy: 8, r: 6.5, vectorEffect: 'non-scaling-stroke' }),
    h('path', { d: 'M8 7V11M8 4.5V5.5', vectorEffect: 'non-scaling-stroke' }),
  )
}

/** A token-styled button; `variant` picks the fill family and `size` the density. */
export function Button(props: {
  variant?: 'primary' | 'ghost' | 'outline' | 'danger'
  size?: 'md' | 'sm'
} & ButtonHTMLAttributes<HTMLButtonElement>): ReactNode {
  const { variant = 'ghost', size = 'md', className, children, ...rest } = props
  return h('button', { ...rest, type: 'button', className: cx('pgw-btn', `pgw-btn--${variant}`, `pgw-btn--${size}`, className) }, children)
}

/** The themed native input: wrapper for layout, native input for every attribute. */
export function Input(props: InputHTMLAttributes<HTMLInputElement> & { className?: string }): ReactNode {
  const { className, ...rest } = props
  return h('span', { className: cx('pgw-input', className) }, h('input', { className: 'pgw-input__control', ...rest }))
}

/** A two-state toggle; the capsule keys its look off aria-checked, not a parallel class. */
export function Switch(props: {
  checked: boolean
  label: string
  disabled?: boolean
  title?: string
  className?: string
  onChange(next: boolean): void
}): ReactNode {
  return h(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': props.checked,
      'aria-label': props.label,
      title: props.title,
      disabled: props.disabled === true,
      className: cx('pgw-switch', props.className),
      onClick: () => props.onChange(!props.checked),
    },
    h('span', { className: 'pgw-switch__thumb' }),
  )
}

/** A native checkbox inside a caller-labelled row. */
export function Checkbox(props: {
  checked: boolean
  label: ReactNode
  disabled?: boolean
  title?: string
  className?: string
  modalAutofocus?: boolean
  onChange(next: boolean): void
}): ReactNode {
  return h(
    'label',
    { className: cx('pgw-check', props.className), title: props.title },
    h(
      'span',
      { className: 'pgw-check__control' },
      h('input', {
        type: 'checkbox',
        checked: props.checked,
        disabled: props.disabled === true,
        'data-modal-autofocus': props.modalAutofocus === true || undefined,
        onChange: (event) => props.onChange(event.target.checked),
      }),
      h('span', { className: 'pgw-check__mark', 'aria-hidden': true }, h(IconCheckOutlineRegular, { size: 12 })),
    ),
    h('span', null, props.label),
  )
}

/** A read-only capsule badge; only the palette varies. */
export function Tag(props: {
  tone?: 'neutral' | 'outline' | 'solid' | 'quiet' | 'success' | 'warning' | 'danger' | 'info'
  className?: string
  title?: string
  children?: ReactNode
}): ReactNode {
  return h('span', { className: cx('pgw-tag', props.className), 'data-tone': props.tone ?? 'outline', title: props.title }, props.children)
}

export interface SegmentedOption<Value extends string> {
  value: Value
  label: string
  title?: string
  disabled?: boolean
}

type WalkKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

function isWalkKey(key: string): key is WalkKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End'
}

/** The enabled option a walk key lands on from the selected one, wrapping at the ends. */
function walk<Value extends string>(options: readonly SegmentedOption<Value>[], from: number, key: WalkKey): SegmentedOption<Value> | undefined {
  const enabled = options.filter((option) => option.disabled !== true)
  if (key === 'Home') return enabled[0]
  if (key === 'End') return enabled[enabled.length - 1]
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
  const count = options.length
  for (let offset = 1; offset < count; offset += 1) {
    const candidate = options[((from + step * offset) % count + count) % count]
    if (candidate !== undefined && candidate.disabled !== true) return candidate
  }
  return undefined
}

/** A tablist of equal-width segments with one sliding indicator; the owner holds the value. */
export function SegmentedControl<Value extends string>(props: {
  id: string
  label?: string
  value: Value
  disabled?: boolean
  options: readonly SegmentedOption<Value>[]
  onChange(next: Value): void
  className?: string
}): ReactNode {
  const { id, label, value, disabled = false, options, onChange, className } = props
  const list = useRef<HTMLDivElement>(null)
  const selected = options.findIndex((option) => option.value === value)
  // A walk key reports the next value and the owner re-renders with it; the
  // keyboard then follows the selection so the roving tabindex stays usable.
  useEffect(() => {
    const root = list.current
    if (root === null) return
    if (!root.contains(document.activeElement)) return
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [value])
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (!isWalkKey(event.key)) return
    event.preventDefault()
    const target = walk(options, selected, event.key)
    if (target !== undefined && target.value !== value) onChange(target.value)
  }
  const indicator = { '--pgw-seg-count': String(options.length), '--pgw-seg-index': String(selected) } as CSSProperties
  return h(
    'div',
    { ref: list, role: 'tablist', 'aria-label': label, className: cx('pgw-seg', className), style: indicator },
    h('span', { 'aria-hidden': true, className: 'pgw-seg__indicator' }),
    options.map((option) => {
      const active = option.value === value
      return h(
        'button',
        {
          key: option.value,
          id: `${id}-${option.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          tabIndex: active ? 0 : -1,
          disabled: disabled || option.disabled === true,
          title: option.title,
          className: 'pgw-seg__tab',
          onClick: () => {
            if (!active) onChange(option.value)
          },
          onKeyDown,
        },
        option.label,
      )
    }),
  )
}

export interface SegmentedTab<Value extends string = string> {
  value: Value
  label: ReactNode
  id: string
  panelId: string
}

/** Equal-width controlled tabs with a sliding indicator; panels stay caller-owned. */
export function SegmentedTabs<Value extends string>(props: {
  items: readonly [SegmentedTab<Value>, ...SegmentedTab<Value>[]]
  value: Value
  onChange(next: Value): void
  label: string
  className?: string
  size?: 'sm' | 'md'
}): ReactNode {
  const { items, value, onChange, label, className, size = 'md' } = props
  const selectedIndex = items.findIndex((item) => item.value === value)
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>, index: number): void => {
    let next: number
    switch (event.key) {
      case 'ArrowLeft':
        next = (index + items.length - 1) % items.length
        break
      case 'ArrowRight':
        next = (index + 1) % items.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = items.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
    const tablist = event.currentTarget.parentElement
    const nextItem = items[next]
    if (tablist === null || nextItem === undefined) return
    tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]').item(next).focus()
    onChange(nextItem.value)
  }
  return h(
    'div',
    {
      role: 'tablist',
      'data-size': size,
      'aria-label': label,
      className: cx('pgw-tabs', className),
      style: { gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` },
    },
    h('span', {
      className: 'pgw-tabs__indicator',
      'aria-hidden': true,
      style: { width: `calc((100% - 2 * var(--pgw-tabs-inset)) / ${items.length})`, transform: `translateX(${selectedIndex * 100}%)` },
    }),
    items.map((item, index) =>
      h(
        'button',
        {
          key: item.value,
          id: item.id,
          type: 'button',
          role: 'tab',
          className: 'pgw-tabs__tab',
          'aria-selected': value === item.value,
          'aria-controls': item.panelId,
          tabIndex: value === item.value ? 0 : -1,
          onClick: () => onChange(item.value),
          onKeyDown: (event) => onKeyDown(event, index),
        },
        item.label,
      ),
    ),
  )
}

export interface MenuItem {
  id: string
  label: ReactNode
  disabled?: boolean
  icon?: ReactNode
}

export interface MenuSeparator {
  type: 'separator'
  id: string
}

export interface MenuLabel {
  type: 'label'
  id: string
  text: string
}

export type MenuEntry = MenuItem | MenuSeparator | MenuLabel

const NO_ITEMS: readonly MenuEntry[] = []

/** What a Tab press means while a menu is open. */
export type MenuTabDecision = 'none' | 'close' | 'activate-row' | 'enter-first'

/**
 * Tab walks through an open menu the way the host's menu does: Shift+Tab
 * closes it, Tab from the anchor enters the first row, and Tab on a row
 * activates that row. Anywhere else the browser keeps its own traversal.
 */
export function menuTabDecision(props: { inList: boolean; onAnchor: boolean; shiftKey: boolean; rowFocused: boolean }): MenuTabDecision {
  if (!props.inList && !props.onAnchor) return 'none'
  if (props.shiftKey) return 'close'
  if (props.inList) return props.rowFocused ? 'activate-row' : 'none'
  return 'enter-first'
}

/**
 * An anchored dropdown menu. While open, Shift+Tab closes it and hands the
 * keyboard back to the anchor; Tab from the anchor enters the first row and
 * Tab on a row activates that row. Arrows, Home and End walk the rows; Escape
 * closes and returns focus; a press outside the anchor and list closes it.
 * Selecting a row lets the owner decide whether the menu stays open
 * (multi-select uses that); if it closes, focus returns to the anchor instead
 * of falling to the page body.
 */
export function Menu(props: {
  open: boolean
  anchor: ReactNode
  items?: readonly MenuEntry[]
  selectedId?: string
  selectedIds?: readonly string[]
  selection?: 'check' | 'fill'
  onSelect?: (id: string) => void
  onClose: () => void
  align?: 'start' | 'end'
  className?: string
  listClassName?: string
}): ReactNode {
  const { open, anchor, items = NO_ITEMS, selectedId, selectedIds, selection = 'check', onSelect, onClose, align = 'start', className, listClassName } = props
  const rootRef = useRef<HTMLSpanElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number } | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const refocus = useCallback((): void => {
    rootRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [])

  const place = useCallback((): void => {
    const root = rootRef.current
    const list = listRef.current
    if (root === null || list === null) return
    const r = root.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const margin = 12
    const width = list.offsetWidth
    const height = list.scrollHeight
    let left = align === 'end' ? r.right - width : r.left
    left = Math.max(margin, Math.min(left, vw - margin - width))
    let top = r.bottom + 4
    let maxHeight: number | undefined
    if (top + height > vh - margin) {
      if (r.top - 4 - height >= margin) top = r.top - 4 - height
      else maxHeight = Math.max(80, vh - margin - top)
    }
    setPos((prev) => {
      if (prev !== null && prev.left === left && prev.top === top && prev.maxHeight === maxHeight) return prev
      return maxHeight === undefined ? { left, top } : { left, top, maxHeight }
    })
  }, [align])

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    place()
  }, [open, place, items])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target) === true || listRef.current?.contains(target) === true) return
      onCloseRef.current()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
      const focused = document.activeElement
      const inList = focused instanceof Node && listRef.current?.contains(focused) === true
      const onAnchor = focused === null || focused === document.body || rootRef.current?.contains(focused) === true
      if (event.key === 'Tab') {
        const decision = menuTabDecision({
          inList,
          onAnchor,
          shiftKey: event.shiftKey,
          rowFocused: focused instanceof HTMLButtonElement && focused.getAttribute('role') === 'menuitem',
        })
        if (decision === 'none') return
        if (decision === 'close') {
          event.preventDefault()
          onCloseRef.current()
          refocus()
          return
        }
        if (decision === 'activate-row') {
          event.preventDefault()
          if (focused instanceof HTMLButtonElement) focused.click()
          return
        }
        const first = listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        if (first === undefined || first === null) return
        event.preventDefault()
        first.focus()
        return
      }
      if (!inList && !onAnchor) return
      const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
      if (buttons.length === 0) return
      const index = buttons.indexOf(focused as HTMLButtonElement)
      let next: number | undefined
      switch (event.key) {
        case 'ArrowDown':
          next = index < 0 ? 0 : (index + 1) % buttons.length
          break
        case 'ArrowUp':
          next = index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length
          break
        case 'Home':
          next = 0
          break
        case 'End':
          next = buttons.length - 1
          break
        default:
          return
      }
      event.preventDefault()
      buttons[next]?.focus()
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.shiftKey || event.defaultPrevented || event.isComposing) return
      if (event.ctrlKey || event.altKey || event.metaKey) return
      event.preventDefault()
      onCloseRef.current()
      refocus()
    }
    const onWindowBlur = (): void => {
      if (document.activeElement instanceof HTMLIFrameElement) onCloseRef.current()
    }
    const reposition = (): void => place()
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keydown', onEscape, true)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keydown', onEscape, true)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [open, place, refocus])

  const select = (entry: MenuItem): void => {
    if (entry.disabled === true) return
    onSelect?.(entry.id)
    queueMicrotask(() => {
      if (openRef.current) return
      const active = document.activeElement
      if (active === null || active === document.body || listRef.current?.contains(active) === true) refocus()
    })
  }

  const row = (entry: MenuEntry): ReactNode => {
    if ('type' in entry) {
      return entry.type === 'separator'
        ? h('div', { key: entry.id, className: 'pgw-menu__sep', role: 'separator' })
        : h('div', { key: entry.id, className: 'pgw-menu__heading', role: 'presentation' }, entry.text)
    }
    const selected = entry.id === selectedId || selectedIds?.includes(entry.id) === true
    return h(
      'button',
      {
        key: entry.id,
        type: 'button',
        role: 'menuitem',
        disabled: entry.disabled === true,
        className: cx('pgw-menu__item', selected && selection === 'fill' ? 'pgw-menu__item--fill' : undefined),
        onClick: () => select(entry),
      },
      entry.icon === undefined ? null : h('span', { className: 'pgw-menu__icon' }, entry.icon),
      h('span', { className: 'pgw-menu__label' }, entry.label),
      selected && selection === 'check' ? h(IconCheckOutlineRegular, { size: 14, className: 'pgw-menu__check' }) : null,
    )
  }

  const list = open
    ? createPortal(
        h(
          'div',
          {
            ref: listRef,
            role: 'menu',
            className: cx('pgw-menu__list', listClassName),
            style: {
              left: pos?.left ?? 0,
              top: pos?.top ?? 0,
              visibility: pos === null ? 'hidden' : 'visible',
              ...(pos?.maxHeight === undefined ? {} : { maxHeight: pos.maxHeight }),
            },
            onClick: (event) => event.stopPropagation(),
          },
          items.map(row),
        ),
        document.body,
      )
    : null

  return h('span', { ref: rootRef, className: cx('pgw-menu', className) }, anchor, list)
}

/**
 * A hover-triggered information card portaled to the body. It opens after the
 * pointer dwell, keeps the pointer's grace while crossing to the card, and
 * dismisses on a press or click of its anchor (the host card behaves the same
 * so a menu opened by that anchor never fights with it).
 */
export function HoverCard(props: { anchor: ReactNode; content: ReactNode; openDelayMs?: number; disabled?: boolean }): ReactNode {
  const { anchor, content, openDelayMs = 500, disabled = false } = props
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const rootRef = useRef<HTMLSpanElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const showTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const hovered = useRef(false)

  const clearShow = useCallback((): void => {
    if (showTimer.current !== undefined) {
      clearTimeout(showTimer.current)
      showTimer.current = undefined
    }
  }, [])
  const clearHide = useCallback((): void => {
    if (hideTimer.current !== undefined) {
      clearTimeout(hideTimer.current)
      hideTimer.current = undefined
    }
  }, [])
  const close = useCallback((): void => {
    clearShow()
    clearHide()
    setOpen(false)
    setPos(null)
  }, [clearShow, clearHide])

  const scheduleShow = useCallback((): void => {
    if (disabled) return
    clearHide()
    clearShow()
    showTimer.current = setTimeout(() => {
      showTimer.current = undefined
      setOpen(true)
    }, openDelayMs)
  }, [disabled, openDelayMs, clearShow, clearHide])

  // Disabling closes the card; re-enabling while the pointer still rests on
  // the anchor restarts the dwell instead of waiting for another entry.
  const prevDisabled = useRef(disabled)
  useEffect(() => {
    const wasDisabled = prevDisabled.current
    prevDisabled.current = disabled
    if (disabled) {
      close()
      return
    }
    if (wasDisabled && hovered.current) scheduleShow()
  }, [disabled, close, scheduleShow])

  useEffect(
    () => () => {
      clearShow()
      clearHide()
    },
    [clearShow, clearHide],
  )

  useLayoutEffect(() => {
    if (!open) return
    const root = rootRef.current
    if (root === null) return
    if (root.closest('[inert], [hidden]') !== null) {
      close()
      return
    }
    const place = (): void => {
      const card = cardRef.current
      if (card === null) return
      const r = root.getBoundingClientRect()
      const width = card.offsetWidth > 0 ? card.offsetWidth : 244
      const height = card.offsetHeight
      const vw = window.innerWidth
      const vh = window.innerHeight
      const margin = 8
      const gap = 8
      const clampX = (x: number): number => Math.max(margin, Math.min(x, vw - margin - width))
      const clampY = (y: number): number => Math.max(margin, Math.min(y, vh - margin - height))
      const candidates = [
        { left: r.right + gap, top: clampY(r.top) },
        { left: r.left - gap - width, top: clampY(r.top) },
        { left: clampX(r.left), top: r.bottom + gap },
        { left: clampX(r.left), top: r.top - gap - height },
      ]
      const fits = (p: { left: number; top: number }): boolean =>
        p.left >= margin && p.top >= margin && p.left + width <= vw - margin && p.top + height <= vh - margin
      const first = candidates[0] as { left: number; top: number }
      const pick = candidates.find(fits) ?? { left: clampX(first.left), top: clampY(first.top) }
      setPos((prev) => (prev !== null && prev.left === pick.left && prev.top === pick.top ? prev : pick))
    }
    place()
    // The card is positioned in viewport coordinates, so it must follow layout
    // changes that move the anchor or the card while it is open. Observer and
    // scroll bursts coalesce into at most one measurement per animation frame.
    let frame: number | undefined
    const schedulePlace = (): void => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        place()
      })
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedulePlace)
    if (resize !== null) {
      for (let element: HTMLElement | null = root; element !== null; element = element.parentElement) resize.observe(element)
      if (cardRef.current !== null) resize.observe(cardRef.current)
    }
    const shifts = new MutationObserver(schedulePlace)
    shifts.observe(document.body, { childList: true, subtree: true, characterData: true })
    // A drawer or tab panel hidden under the open card must not leave the card
    // floating over the page; the host card closes on the same attributes.
    const visibility = new MutationObserver(() => {
      if (root.closest('[inert], [hidden]') !== null) close()
    })
    const layout = new MutationObserver(schedulePlace)
    for (let ancestor = root.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
      visibility.observe(ancestor, { attributes: true, attributeFilter: ['inert', 'hidden'] })
      layout.observe(ancestor, { attributes: true, attributeFilter: ['class', 'style'] })
    }
    window.addEventListener('resize', schedulePlace)
    window.addEventListener('scroll', schedulePlace, true)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      resize?.disconnect()
      shifts.disconnect()
      visibility.disconnect()
      layout.disconnect()
      window.removeEventListener('resize', schedulePlace)
      window.removeEventListener('scroll', schedulePlace, true)
    }
  }, [open, close])

  const hide = (): void => {
    clearShow()
    clearHide()
    hideTimer.current = setTimeout(() => {
      hideTimer.current = undefined
      setOpen(false)
      setPos(null)
    }, 200)
  }
  const onPointerEnter = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (event.pointerType === 'touch') return
    if (event.pointerType === 'mouse' && typeof window.matchMedia === 'function' && !window.matchMedia('(any-hover: hover)').matches) return
    hovered.current = true
    if (disabled) return
    clearHide()
    if (open) return
    scheduleShow()
  }
  const onPointerLeave = (): void => {
    hovered.current = false
    clearShow()
    if (open) hide()
  }
  // Portal content is a React child, but its clicks and text selection do not
  // activate the anchor. Pressing the anchor itself resets the hover state so a
  // reopened menu cannot revive a stale dwell when it is disabled.
  const dismissFromAnchor = (event: SyntheticEvent<HTMLSpanElement>): void => {
    const target = event.target
    if (target instanceof Node && cardRef.current?.contains(target) === true) return
    hovered.current = false
    close()
  }
  const card =
    open &&
    createPortal(
      h(
        'div',
        {
          ref: cardRef,
          className: 'pgw-hover__card',
          style: { left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos === null ? 'hidden' : 'visible' },
        },
        content,
      ),
      document.body,
    )
  return h(
    'span',
    {
      ref: rootRef,
      className: 'pgw-hover',
      onPointerEnter,
      onPointerLeave,
      onPointerDownCapture: dismissFromAnchor,
      onClickCapture: dismissFromAnchor,
    },
    anchor,
    card,
  )
}

/**
 * The shared risk acknowledgement dialog: a portaled modal that focuses its
 * acknowledgement, traps Tab, closes on Escape or the mask, and returns focus
 * to the invoking control. The confirm button stays unavailable until the box
 * is checked.
 */
export function RiskConfirmation(props: {
  open: boolean
  title: string
  description: ReactNode
  acknowledgeLabel: string
  cancelLabel: string
  closeLabel: string
  confirmLabel: string
  acknowledged: boolean
  disabled?: boolean
  onAcknowledgedChange(next: boolean): void
  onCancel(): void
  onConfirm(): void
}): ReactNode {
  const { open, title, description, acknowledgeLabel, cancelLabel, closeLabel, confirmLabel, acknowledged, disabled = false } = props
  const dialogRef = useRef<HTMLDivElement>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  const onCancelRef = useRef(props.onCancel)
  onCancelRef.current = props.onCancel
  const titleId = `pgw-risk-title-${useId().replace(/[^\w-]/g, '')}`

  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    if (dialog === null) return
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusable = (): HTMLElement[] =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'),
      ).filter((item) => item.closest('[inert], [hidden]') === null)
    const initial = dialog.querySelector<HTMLElement>('[data-modal-autofocus]') ?? focusable()[0] ?? dialog
    initial.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
      if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault()
        if (!event.repeat) onCancelRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusable()
      const first = items[0] ?? dialog
      const last = items[items.length - 1] ?? dialog
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === dialog || !dialog.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || active === dialog || !dialog.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const target = restoreRef.current
      restoreRef.current = null
      if (target !== null && target.isConnected) target.focus()
    }
  }, [open])

  if (!open) return null
  return createPortal(
    h(
      'div',
      { className: 'pgw-modal', role: 'presentation' },
      h('div', { className: 'pgw-modal__mask', 'aria-hidden': true, onClick: () => onCancelRef.current() }),
      h(
        'div',
        {
          ref: dialogRef,
          className: 'pgw-modal__dialog pgw-risk',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          tabIndex: -1,
        },
        h(
          'div',
          { className: 'pgw-modal__content' },
          h(
            'div',
            { className: 'pgw-modal__header' },
            h(
              'h2',
              { className: 'pgw-modal__title', id: titleId },
              h(IconWarningOutlineRegular, { size: 18, className: 'pgw-modal__warning' }),
              title,
            ),
            h(
              'button',
              { type: 'button', className: 'pgw-modal__close', 'aria-label': closeLabel, onClick: () => onCancelRef.current() },
              h(IconCloseOutlineRegular, { size: 14 }),
            ),
          ),
          h(
            'div',
            { className: 'pgw-modal__body' },
            h('p', { className: 'pgw-risk__description' }, description),
            h(Checkbox, {
              className: 'pgw-risk__ack',
              checked: acknowledged,
              disabled,
              modalAutofocus: true,
              label: acknowledgeLabel,
              onChange: props.onAcknowledgedChange,
            }),
          ),
        ),
        h(
          'div',
          { className: 'pgw-modal__footer' },
          h(Button, { variant: 'outline', className: 'pgw-risk__cancel', onClick: () => onCancelRef.current() }, cancelLabel),
          h(Button, { variant: 'primary', className: 'pgw-risk__confirm', disabled: disabled || !acknowledged, onClick: props.onConfirm }, confirmLabel),
        ),
      ),
    ),
    document.body,
  )
}
