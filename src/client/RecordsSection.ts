/**
 * The card's records table — the only one (docs/adr/0039): the latest records
 * and the day files behind them are drawn the same way, so a reader learns one
 * table and one way to open a row. What is read follows the card's range: a day
 * range goes to the disk query, which reaches records the memory no longer
 * holds; with recording off only the memory's latest records are left. The
 * event filter narrows either source.
 */
import { Button, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import type { QueryEvent } from '../query.ts'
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

/** How many memory records one step of 「加载更多」 adds. */
const MEMORY_STEP = 10
/** How many rows the query hands out at a time. */
const PAGE = 50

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
  const [open, setOpen] = useState<string | null>(null)
  const [more, setMore] = useState(MEMORY_STEP)
  const live = useRef<AbortController | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const run = useCallback(
    (mode: Record<string, unknown>, signal: AbortSignal): void => {
      void fetchRecords(ctx, mode, signal).then((r) => {
        if (signal.aborted) return
        if (!r.ok) {
          setState({ status: 'error', items: [], matched: 0, unmapped: 0, risk: 0, coverage: { storage: 'disk', scan: 'partial', reasons: [], detection: 'unknown' }, message: failureText(r.failure, t) })
          return
        }
        setState(r.value)
        // a build that is still going asks again on its own; one that ran out of
        // its slice waits for the reader to ask for the next one
        if (r.value.status === 'building' && r.value.retryMs !== undefined) {
          timer.current = setTimeout(() => {
            void fetchRecords(ctx, { mode: 'poll', queryId: r.value.queryId }, signal).then((again) => {
              if (signal.aborted || !again.ok) return
              setState(again.value)
            })
          }, r.value.retryMs)
        }
      })
    },
    [ctx, t],
  )

  // a new range, filter, session or refresh is a new query: the old one is dropped
  useEffect(() => {
    live.current?.abort()
    if (timer.current) clearTimeout(timer.current)
    setOpen(null)
    setMore(MEMORY_STEP)
    if (!recordOn) {
      setState(null)
      return
    }
    const ac = new AbortController()
    live.current = ac
    run(
      {
        mode: 'start',
        from: firstDay(range),
        to: dayAfterToday(),
        event,
        limit: PAGE,
        ...(props.sessionId ? { session: props.sessionId } : {}),
      },
      ac.signal,
    )
    return () => {
      ac.abort()
      if (timer.current) clearTimeout(timer.current)
    }
  }, [range, event, recordOn, props.sessionId, props.reloadKey, run])

  const again = (mode: Record<string, unknown>): void => {
    live.current?.abort()
    // a build that was still paging would otherwise answer over this one
    if (timer.current) clearTimeout(timer.current)
    const ac = new AbortController()
    live.current = ac
    run(mode, ac.signal)
  }

  const toggle = (id: string): void => setOpen((was) => (was === id ? null : id))

  const memory = recent.filter((r) => matches(r, event))
  const disk = state?.items ?? []
  const rows = recordOn ? disk : memory.slice(0, more)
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
  // one way to read further, whichever source the rows came from
  const nextCursor = recordOn && (state?.status === 'ready' || state?.status === 'partial') ? state.nextCursor : undefined
  const footer =
    nextCursor !== undefined
      ? (): void => again({ mode: 'page', cursor: nextCursor })
      : !recordOn && memory.length > more
        ? (): void => setMore((n) => n + MEMORY_STEP)
        : undefined
  const emptyNode = props.empty ?? h('div', { className: 'pgw-empty pgw-empty--block' }, t('query.empty'))
  // a scan that is still going says so above; the empty state waits until there
  // is an answer, or the diagram would flash between the first and the last slice
  const settled = !recordOn || (state !== null && state.status !== 'building')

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
    state?.status === 'paused' && state.canResume
      ? h(Button, { variant: 'ghost', size: 'sm', onClick: () => again({ mode: 'resume', queryId: state.queryId }) }, t('query.resume'))
      : null,
    coverage?.detection === 'off' ? h('div', { className: 'pgw-meta' }, t('query.detectionOff')) : null,
    rows.length === 0
      ? settled
        ? emptyNode
        : null
      : h(
          'div',
          { className: 'pgw-recs' },
          h(RecordHead, { t }),
          // a list of disclosure buttons: each names its own columns, so the visual heads need no table semantics
          h(
            'ul',
            { className: 'pgw-recs__list', 'aria-label': t('query.title') },
            recordOn
              ? disk.map((s) => h(SummaryRow, { key: s.ref, ctx, t, s, open: open === s.ref, toggle: () => toggle(s.ref), viewable: props.viewable }))
              : memory.slice(0, more).map((r) => h(RecordRow, { key: r.key, ctx, t, r, open: open === String(r.key), toggle: () => toggle(String(r.key)), viewable: props.viewable.has(r.key) })),
          ),
        ),
    footer !== undefined ? h(Button, { variant: 'ghost', size: 'sm', onClick: footer }, t('query.more')) : null,
  )
}
