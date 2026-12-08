/**
 * The card's records table — the only one (docs/adr/0039): the latest records
 * and the day files behind them are drawn the same way, so a reader learns one
 * table and one way to open a row. What is read follows the card's range: a day
 * range goes to the disk query, which reaches records the memory no longer
 * holds; with recording off only the memory's latest records are left. The
 * event filter narrows either source.
 *
 * A page is a page: a published snapshot answers the same rows a page at a
 * time. The client asks for a page by the row it starts at, so stepping back
 * and jumping to a page both cost one answer, and a page already read is kept
 * rather than asked for again.
 */
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  Input,
  Menu,
  SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'

import type { QueryEvent, QuerySummary } from '../query.ts'
import type { MaskRecord } from '../records.ts'
import type { Key, T } from './locales.ts'
import { failureText, fetchRecords, type ClientCtx } from './rpc.ts'
import { RecordHead, RecordRow, SummaryRow } from './StatsParts.ts'
import { firstPageStale, jumpTarget, pageCount, pageHasRows, pageOfRow, pageQuery, type QueryState, type Range } from './view.ts'

/** The events the filter narrows by. */
const EVENTS = [
  { value: 'all', label: 'query.event.all' },
  { value: 'anomalies', label: 'query.event.anomalies' },
  { value: 'unmapped', label: 'query.event.unmapped' },
  { value: 'exfil', label: 'query.event.exfil' },
  { value: 'failed', label: 'query.event.failed' },
] as const

/** The page sizes the list offers, and the one it starts at (docs/adr/0039). */
const SIZES = [10, 20, 50] as const
/** Rows a page shows until the reader picks another size: the smallest offered, so the table fits one screen. */
const SIZE = 10

/** The first day of the range, as the day files are named. */
function firstDay(range: Range): string {
  const days = range === 'today' ? 1 : range === 'week' ? 7 : 30
  const d = new Date()
  d.setDate(d.getDate() - (days - 1))
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** The day after today, so the range ends where the files do. */
function dayAfterToday(): string {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** Whether a memory record matches the filter, by the same rules the query reads day files by. */
function matches(r: MaskRecord, event: QueryEvent): boolean {
  if (event === 'all') return true
  if (event === 'anomalies') return r.unmapped > 0 || (r.exfil ?? 0) > 0 || r.failed === true
  if (event === 'unmapped') return r.unmapped > 0
  if (event === 'exfil') return (r.exfil ?? 0) > 0
  return r.failed === true
}

/** One page of the query, kept so a page already read is not asked for again. */
interface Page {
  items: QuerySummary[]
  nextCursor?: string
}

export function RecordsSection(props: {
  ctx: ClientCtx
  t: T
  range: Range
  /** What the memory holds: the whole list while recording is off. */
  recent: MaskRecord[]
  /** False when `record` is off: nothing on disk to query. */
  recordOn: boolean
  /** Bumped by the card's refresh: the query starts over rather than being patched. */
  reloadKey: number
  /** Record keys whose sent body is kept, for the vendor view. */
  viewable: Set<number>
  /** Drawn where the list has nothing to show. */
  empty?: ReactNode
  sessionId?: string
}): ReactNode {
  const { ctx, t, range, recent, recordOn } = props
  const [event, setEvent] = useState<QueryEvent>('all')
  const [state, setState] = useState<QueryState | null>(null)
  const [pages, setPages] = useState<Page[]>([])
  const [page, setPage] = useState(0)
  const [size, setSize] = useState<number>(SIZE)
  const [sizeOpen, setSizeOpen] = useState(false)
  const [jump, setJump] = useState('1')
  const [jumpError, setJumpError] = useState<string | null>(null)
  /**
   * The size a new query asks for. It is held apart from the state above so a
   * change of size does not restart a scan that is already running (docs/adr/0039).
   */
  const sizeRef = useRef(SIZE)
  const [open, setOpen] = useState<string | null>(null)
  const live = useRef<AbortController | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** The newest record a query that matched nothing has already asked again for. */
  const askedFor = useRef<number | undefined>(undefined)

  const failed = useCallback(
    (message: string): void => {
      setState({ status: 'error', items: [], matched: 0, unmapped: 0, risk: 0, coverage: { storage: 'disk', scan: 'partial', reasons: [], detection: 'unknown' }, message })
      setPages([])
      setSizeOpen(false)
    },
    [],
  )

  /** One page of a snapshot: ask for it, and keep it where the pager looks. */
  const load = useCallback(
    (snapshotId: string, page: number, pageSize: number, signal: AbortSignal): void => {
      void fetchRecords(ctx, pageQuery(snapshotId, page, pageSize), signal).then((r) => {
        if (signal.aborted) return
        if (!r.ok) {
          failed(failureText(r.failure, t))
          return
        }
        const v = r.value
        setState(v)
        setPages((was) => {
          const next = [...was]
          next[page] = { items: v.items, ...(v.nextCursor ? { nextCursor: v.nextCursor } : {}) }
          return next
        })
        setPage(page)
      })
    },
    [ctx, t, failed],
  )

  /**
   * The first page a scan publishes. When the reader changed the page size
   * while the scan was running, that page was cut at the older size: ask for
   * it again at the size in hand rather than show a page of another length.
   */
  const adopt = useCallback(
    (v: QueryState, signal: AbortSignal): void => {
      setState(v)
      const snapshotId = v.snapshotId
      if (snapshotId !== undefined && firstPageStale(v.items.length, v.matched, sizeRef.current)) {
        load(snapshotId, 0, sizeRef.current, signal)
        return
      }
      setPages(v.items.length > 0 ? [{ items: v.items, ...(v.nextCursor ? { nextCursor: v.nextCursor } : {}) }] : [])
      setPage(0)
    },
    [load],
  )

  /** A build that is still going asks again on its own; a paused one waits for the reader. */
  const poll = useCallback(
    (queryId: string, signal: AbortSignal): void => {
      timer.current = setTimeout(() => {
        void fetchRecords(ctx, { mode: 'poll', queryId }, signal).then((again) => {
          if (signal.aborted) return
          if (!again.ok) return
          adopt(again.value, signal)
          const v = again.value
          if (v.status === 'building' && v.retryMs !== undefined) poll(queryId, signal)
        })
      }, 200)
    },
    [ctx, adopt],
  )

  const start = useCallback(
    (signal: AbortSignal): void => {
      void fetchRecords(
        ctx,
        {
          mode: 'start',
          from: firstDay(range),
          to: dayAfterToday(),
          event,
          limit: sizeRef.current,
          ...(props.sessionId ? { session: props.sessionId } : {}),
        },
        signal,
      ).then((r) => {
        if (signal.aborted) return
        if (!r.ok) {
          failed(failureText(r.failure, t))
          return
        }
        adopt(r.value, signal)
        if (r.value.status === 'building' && r.value.queryId !== undefined) poll(r.value.queryId, signal)
      })
    },
    [ctx, t, range, event, props.sessionId, failed, adopt, poll],
  )

  // a new range, filter, session or refresh is a new query: the old one is dropped
  useEffect(() => {
    live.current?.abort()
    if (timer.current) clearTimeout(timer.current)
    askedFor.current = undefined
    setOpen(null)
    setPage(0)
    setJump('1')
    setJumpError(null)
    setSizeOpen(false)
    // a new query starts from nothing: a page of the old snapshot must not answer for a new one
    setState(null)
    setPages([])
    if (!recordOn) {
      return
    }
    const ac = new AbortController()
    live.current = ac
    start(ac.signal)
    return () => {
      ac.abort()
      if (timer.current) clearTimeout(timer.current)
    }
  }, [recordOn, range, event, props.sessionId, props.reloadKey, start])

  /**
   * A range that matched nothing is the one case where a new record can be
   * picked up without sending the reader elsewhere: the card refreshes its own
   * numbers every so often, and the table asks again instead of sitting on
   * 「正在读取记录…」 until someone happens to press refresh (docs/adr/0039).
   */
  useEffect(() => {
    if (!recordOn || state === null || state.status !== 'ready' || state.matched !== 0) return
    const top = recent[0]?.key
    if (top === undefined || top === askedFor.current) return
    askedFor.current = top
    live.current?.abort()
    const ac = new AbortController()
    live.current = ac
    start(ac.signal)
  }, [recordOn, state, recent, start])

  /** A scan that ran out of its slice goes on; the page shows what it has once it answers. */
  const resume = (queryId: string): void => {
    live.current?.abort()
    if (timer.current) clearTimeout(timer.current)
    const ac = new AbortController()
    live.current = ac
    void fetchRecords(ctx, { mode: 'resume', queryId }, ac.signal).then((r) => {
      if (ac.signal.aborted) return
      if (!r.ok) {
        failed(failureText(r.failure, t))
        return
      }
      adopt(r.value, ac.signal)
      if (r.value.status === 'building' && r.value.queryId !== undefined) poll(r.value.queryId, ac.signal)
    })
  }

  /**
   * The box follows the page in hand, so its stepper walks from where the
   * reader is rather than from the first page (docs/adr/0039).
   */
  useEffect(() => {
    setJump(String(page + 1))
  }, [page])

  /** Asks again from the start: the answer to a snapshot that expired, or a read that failed. */
  const restart = (): void => {
    live.current?.abort()
    if (timer.current) clearTimeout(timer.current)
    const ac = new AbortController()
    live.current = ac
    start(ac.signal)
  }

  const memory = recent.filter((r) => matches(r, event))
  const memoryPages = pageCount(memory.length, size)
  const diskRows = pages[page]?.items ?? []
  const memoryRows = memory.slice(page * size, page * size + size)
  const rows = recordOn ? diskRows.length : memoryRows.length
  // a complete scan knows how many pages it has; a scan that is still going does not
  const totalPages = recordOn ? (state?.status === 'ready' ? pageCount(state.matched, size) : undefined) : memoryPages
  const hasNext = recordOn ? state?.snapshotId !== undefined && (page + 1) * size < state.matched : page + 1 < memoryPages
  // the snapshot is known but this page is not in hand: it is being read, not missing
  const pageMissing = recordOn && state?.snapshotId !== undefined && pageHasRows(page, size, state.matched) && pages[page] === undefined

  /**
   * A size is a way of reading the same rows, not a new query: keep the first
   * row of the page in hand and take the page it falls on at the new size, so
   * the reader is not sent elsewhere by a change of size (docs/adr/0039).
   */
  const changeSize = (next: number): void => {
    if (next === size) return
    const first = pageOfRow(page * size, next)
    sizeRef.current = next
    setSize(next)
    setPages([])
    setPage(first)
    setOpen(null)
    setJumpError(null)
    if (!recordOn) return
    const snapshotId = state?.snapshotId
    if (snapshotId === undefined) return
    live.current?.abort()
    const ac = new AbortController()
    live.current = ac
    load(snapshotId, first, next, ac.signal)
  }

  /** One page of the snapshot the list holds: a jump asks for it, it is not walked to. */
  const go = (to: number): void => {
    if (to < 0) return
    setOpen(null)
    setJumpError(null)
    if (!recordOn) {
      setPage(to)
      return
    }
    // A page in hand answers at once, but a request still in flight would land
    // after it and take the list back to the page it asked for.
    live.current?.abort()
    if (pages[to] !== undefined) {
      setPage(to)
      return
    }
    const snapshotId = state?.snapshotId
    if (snapshotId === undefined) return
    const ac = new AbortController()
    live.current = ac
    load(snapshotId, to, size, ac.signal)
  }

  /** The page the reader typed, if it is one this list has; otherwise say why not. */
  const jumpTo = (): void => {
    const target = jumpTarget(jump, totalPages)
    if (target === 'empty') {
      setJumpError(t('page.jumpEmpty'))
      return
    }
    if (target === 'out-of-range') {
      setJumpError(t('page.jumpInvalid', { pages: totalPages ?? 1 }))
      return
    }
    setJumpError(null)
    go(target.page)
  }

  const toggle = (id: string): void => setOpen((was) => (was === id ? null : id))

  const sizeItems: MenuEntry[] = SIZES.map((n) => ({ id: String(n), label: t('page.sizeRows', { n }) }))

  const coverage = state?.coverage
  const status = (): string => {
    if (!recordOn) return t('recent.count', { n: memory.length })
    if (state === null) return t('query.loading')
    if (state.status === 'error') return t('query.failed', { message: state.message ?? '' })
    if (state.status === 'building') return t('query.building', { n: state.matched })
    if (state.status === 'paused') return t('query.paused', { reason: t(`query.reason.${state.reason}` as Key) })
    const parts = [t('query.matched', { n: state.matched })]
    if (state.unmapped > 0) parts.push(t('query.unmapped', { n: state.unmapped }))
    if (state.risk > 0) parts.push(t('query.risk', { n: state.risk }))
    if (coverage?.scan === 'partial') parts.push(t('query.partial'))
    return parts.join(' · ')
  }
  const emptyNode = props.empty ?? h('div', { className: 'pgw-empty pgw-empty--block' }, t('query.empty'))
  // What an empty table means depends on why it is empty: a page being read, a
  // scan that stopped at its cap (it has rows, just not all of them), or nothing
  // to read at all.
  const stopped = recordOn && state?.status === 'paused' ? state : undefined
  const nothing = pageMissing
    ? h('div', { className: 'pgw-empty pgw-empty--block' }, t('query.loading'))
    : stopped !== undefined
      ? h('div', { className: 'pgw-empty pgw-empty--block' }, t(stopped.canResume ? 'query.pausedHint' : 'query.tooMany'))
      : recordOn && state !== null && state.status === 'error'
        ? null
        : !recordOn || (state !== null && state.status !== 'building')
          ? emptyNode
          : null

  return h(
    'div',
    { className: 'pgw-recs-block' },
    h(
      'div',
      { className: 'pgw-recs__head' },
      h('span', { className: 'pgw-section__title' }, t('query.title')),
      h(
        'div',
        { className: 'pgw-recs__controls' },
        h(SegmentedControl<QueryEvent>, {
          id: `pgw-records-event-${props.sessionId ?? 'all'}`,
          label: t('query.event'),
          value: event,
          options: EVENTS.map((e) => ({ value: e.value, label: t(e.label as Key) })),
          onChange: setEvent,
        }),
      ),
    ),
    h('div', { className: 'pgw-meta', role: 'status' }, status()),
    state?.status === 'error' ? h(Button, { variant: 'ghost', size: 'sm', onClick: restart }, t('page.retry')) : null,
    stopped?.canResume && stopped.queryId !== undefined
      ? h(Button, { variant: 'ghost', size: 'sm', onClick: () => resume(stopped.queryId as string) }, t('query.resume'))
      : null,
    coverage?.detection === 'off' ? h('div', { className: 'pgw-meta' }, t('query.detectionOff')) : null,
    rows === 0
      ? nothing
      : h(
          'div',
          { className: 'pgw-recs' },
          h(RecordHead, { t }),
          // a list of disclosure buttons: each names its own columns, so the visual heads need no table semantics
          h(
            'ul',
            { className: 'pgw-recs__list', 'aria-label': t('query.title') },
            recordOn
              ? diskRows.map((s) => h(SummaryRow, { key: s.ref, ctx, t, s, open: open === s.ref, toggle: () => toggle(s.ref), viewable: props.viewable }))
              : memoryRows.map((r) => h(RecordRow, { key: r.key, ctx, t, r, open: open === String(r.key), toggle: () => toggle(String(r.key)), viewable: props.viewable.has(r.key) })),
          ),
        ),
    rows > 0
      ? h(
          'div',
          { className: 'pgw-pager' },
          h(Menu, {
            open: sizeOpen,
            onClose: () => setSizeOpen(false),
            items: sizeItems,
            selectedId: String(size),
            onSelect: (id: string) => {
              setSizeOpen(false)
              changeSize(Number(id))
            },
            align: 'end',
            portal: true,
            anchor: h(
              'button',
              {
                type: 'button',
                className: 'pgw-pager__size',
                'aria-haspopup': 'menu',
                'aria-expanded': sizeOpen,
                'aria-label': t('page.sizeAria'),
                title: t('page.sizeAria'),
                onClick: () => setSizeOpen((was) => !was),
              },
              t('page.sizeRows', { n: size }),
              h(IconChevronDownOutlineRegular, { size: 10, className: 'pgw-pager__chevron' }),
            ),
          }),
          h(Button, { variant: 'ghost', size: 'sm', disabled: page === 0, onClick: () => go(0) }, t('page.first')),
          h(Button, { variant: 'ghost', size: 'sm', disabled: page === 0, 'aria-label': t('page.prev'), title: t('page.prev'), onClick: () => go(page - 1) }, h(IconChevronLeftOutlineRegular, { size: 14 })),
          h('span', { className: 'pgw-meta pgw-pager__at' }, totalPages !== undefined ? t('page.at', { page: page + 1, pages: totalPages }) : t('page.no', { page: page + 1 })),
          h(Button, { variant: 'ghost', size: 'sm', disabled: !hasNext, 'aria-label': t('page.next'), title: t('page.next'), onClick: () => go(page + 1) }, h(IconChevronRightOutlineRegular, { size: 14 })),
          h(
            'span',
            { className: 'pgw-pager__jump' },
            h(Input, {
              value: jump,
              // a number input, so the browser's own stepper walks the page number;
              // no max, or a one-page list would clamp every step back to 1 and a
              // page past the end is refused by jumpTo with a reason
              type: 'number',
              inputMode: 'numeric',
              autoComplete: 'off',
              min: 1,
              step: 1,
              className: 'pgw-pager__jump-input',
              'aria-label': t('page.jumpAria'),
              title: totalPages === undefined ? t('page.jumpDisabled') : t('page.jumpAria'),
              placeholder: String(page + 1),
              disabled: totalPages === undefined,
              onChange: (e: ChangeEvent<HTMLInputElement>) => {
                // digits only: the page number is a whole number, and a pasted "第 2 页" must not become one
                setJump(e.target.value.replace(/\D/g, '').slice(0, 6))
                setJumpError(null)
              },
              onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                jumpTo()
              },
            }),
            h(Button, { variant: 'ghost', size: 'sm', disabled: totalPages === undefined, onClick: jumpTo }, t('page.jump')),
          ),
          jumpError !== null ? h('span', { className: 'pgw-pager__error', role: 'status' }, jumpError) : null,
        )
      : null,
  )
}
