/**
 * The card's records table — the only one (docs/adr/0039): the latest records
 * and the day files behind them are drawn the same way, so a reader learns one
 * table and one way to open a row. What is read follows the card's range: a day
 * range goes to the disk query, which reaches records the memory no longer
 * holds; with recording off only the memory's latest records are left. The
 * event filter narrows either source.
 *
 * A page is a page: a published snapshot answers the same rows a page at a
 * time, and the client keeps the cursors it has already fetched, so moving back
 * costs nothing and moving on asks for the next cursor of the same snapshot.
 */
import { Button, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import type { QueryEvent, QuerySummary } from '../query.ts'
import type { MaskRecord } from '../records.ts'
import type { Key, T } from './locales.ts'
import { failureText, fetchRecords, type ClientCtx } from './rpc.ts'
import { RecordHead, RecordRow, SummaryRow } from './StatsParts.ts'
import type { QueryState, Range } from './view.ts'

/** The events the filter narrows by. */
const EVENTS = [
  { value: 'all', label: 'query.event.all' },
  { value: 'anomalies', label: 'query.event.anomalies' },
  { value: 'unmapped', label: 'query.event.unmapped' },
  { value: 'exfil', label: 'query.event.exfil' },
  { value: 'failed', label: 'query.event.failed' },
] as const

/** How many rows one page of the query holds. */
const PAGE = 50
/** How many memory records one page holds: they are already in hand, so pages are small. */
const MEMORY_PAGE = 10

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
  const [open, setOpen] = useState<string | null>(null)
  const live = useRef<AbortController | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const failed = useCallback(
    (message: string): void => {
      setState({ status: 'error', items: [], matched: 0, unmapped: 0, risk: 0, coverage: { storage: 'disk', scan: 'partial', reasons: [], detection: 'unknown' }, message })
      setPages([])
    },
    [],
  )

  /** A build that is still going asks again on its own; a paused one waits for the reader. */
  const poll = useCallback(
    (queryId: string, signal: AbortSignal): void => {
      timer.current = setTimeout(() => {
        void fetchRecords(ctx, { mode: 'poll', queryId }, signal).then((again) => {
          if (signal.aborted) return
          if (!again.ok) return
          setState(again.value)
          const first: Page = { items: again.value.items, ...(again.value.nextCursor ? { nextCursor: again.value.nextCursor } : {}) }
          setPages((was) => (was.length > 1 ? was : [first]))
          const v = again.value
          if (v.status === 'building' && v.retryMs !== undefined) poll(queryId, signal)
        })
      }, 200)
    },
    [ctx],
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
          limit: PAGE,
          ...(props.sessionId ? { session: props.sessionId } : {}),
        },
        signal,
      ).then((r) => {
        if (signal.aborted) return
        if (!r.ok) {
          failed(failureText(r.failure, t))
          return
        }
        const v = r.value
        setState(v)
        setPages(v.items.length > 0 ? [{ items: v.items, ...(v.nextCursor ? { nextCursor: v.nextCursor } : {}) }] : [])
        setPage(0)
        setOpen(null)
        if (v.status === 'building' && v.queryId !== undefined) poll(v.queryId, signal)
      })
    },
    [ctx, t, range, event, props.sessionId, failed, poll],
  )

  // a new range, filter, session or refresh is a new query: the old one is dropped
  useEffect(() => {
    live.current?.abort()
    if (timer.current) clearTimeout(timer.current)
    setOpen(null)
    setPage(0)
    if (!recordOn) {
      setState(null)
      setPages([])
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
      const v = r.value
      setState(v)
      setPages(v.items.length > 0 ? [{ items: v.items, ...(v.nextCursor ? { nextCursor: v.nextCursor } : {}) }] : [])
      setPage(0)
      setOpen(null)
      if (v.status === 'building' && v.queryId !== undefined) poll(v.queryId, ac.signal)
    })
  }

  /** The next page of the same snapshot: it is asked for once, by cursor, and kept. */
  const go = (to: number): void => {
    if (to < 0) return
    setOpen(null)
    if (!recordOn) {
      setPage(to)
      return
    }
    if (pages[to] !== undefined) {
      setPage(to)
      return
    }
    const cursor = pages[to - 1]?.nextCursor
    if (to < 1 || cursor === undefined) return
    live.current?.abort()
    const ac = new AbortController()
    live.current = ac
    void fetchRecords(ctx, { mode: 'page', cursor }, ac.signal).then((r) => {
      if (ac.signal.aborted) return
      if (!r.ok) {
        failed(failureText(r.failure, t))
        return
      }
      const v = r.value
      setState(v)
      setPages((was) => {
        const next = [...was]
        next[to] = { items: v.items, ...(v.nextCursor ? { nextCursor: v.nextCursor } : {}) }
        return next
      })
      setPage(to)
    })
  }

  const toggle = (id: string): void => setOpen((was) => (was === id ? null : id))

  const memory = recent.filter((r) => matches(r, event))
  const memoryPages = Math.max(1, Math.ceil(memory.length / MEMORY_PAGE))
  const diskRows = pages[page]?.items ?? []
  const memoryRows = memory.slice(page * MEMORY_PAGE, page * MEMORY_PAGE + MEMORY_PAGE)
  const rows = recordOn ? diskRows.length : memoryRows.length
  // a complete scan knows how many pages it has; a scan that is still going does not
  const totalPages = recordOn ? (state?.status === 'ready' ? Math.max(1, Math.ceil(state.matched / PAGE)) : undefined) : memoryPages
  const hasNext = recordOn ? pages[page]?.nextCursor !== undefined || pages.length > page + 1 : page < memoryPages - 1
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
  // What an empty table means depends on why it is empty: a scan that stopped at
  // its cap has rows, it just refused to hold them all.
  const stopped = recordOn && state?.status === 'paused' ? state : undefined
  const nothing =
    stopped !== undefined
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
          h(Button, { variant: 'ghost', size: 'sm', disabled: page === 0, onClick: () => go(0) }, t('page.first')),
          h(Button, { variant: 'ghost', size: 'sm', disabled: page === 0, 'aria-label': t('page.prev'), title: t('page.prev'), onClick: () => go(page - 1) }, h(IconChevronLeftOutlineRegular, { size: 14 })),
          h('span', { className: 'pgw-meta pgw-pager__at' }, totalPages !== undefined ? t('page.at', { page: page + 1, pages: totalPages }) : t('page.no', { page: page + 1 })),
          h(Button, { variant: 'ghost', size: 'sm', disabled: !hasNext, 'aria-label': t('page.next'), title: t('page.next'), onClick: () => go(page + 1) }, h(IconChevronRightOutlineRegular, { size: 14 })),
        )
      : null,
  )
}
