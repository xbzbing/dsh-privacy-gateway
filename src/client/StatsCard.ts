/**
 * The statistics card under the bundle's detail page (design §7.4) and, scoped
 * to one session, the Privacy view tab (docs/adr/0017). Drawn with the Web
 * shell's own controls; the pieces are in StatsParts.ts.
 */
import { Button, IconRefreshOutlineRegular, IconWarningOutlineRegular, SegmentedControl, SegmentedTabs, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { createElement as h, useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'

import type { Key, T } from './locales.ts'
import { failureText, fetchOverview, type ClientCtx } from './rpc.ts'
import { Dist, Kpis, Notices, OutboundKpis, ResetButton, SessionSwitch } from './StatsParts.ts'
import { RecordsSection } from './RecordsSection.ts'
import { OutboundSection, OutboundTargets } from './OutboundSection.ts'
import { useLive } from './live.ts'
import { afterRefresh, warnings, type CardState, type Range } from './view.ts'
import { PrincipleDiagram } from './PrincipleDiagram.ts'

const REFRESH_MS = 15_000
/** Records asked for: the fallback list the memory answers with when nothing is kept on disk. */
const LIMIT = 50
const RANGES: Range[] = ['today', 'week', 'month']
/** The two logs under the sums: the masking records, and what left this process (docs/adr/0043). */
type LogTab = 'records' | 'outbound'

function useOverview(ctx: ClientCtx, session?: string): [CardState, () => void, boolean] {
  const [state, setState] = useState<CardState>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const live = useLive()
  const load = useCallback(() => {
    const signal = live.next()
    setBusy(true)
    void fetchOverview(ctx, LIMIT, signal, session).then((r) => {
      if (signal.aborted) return
      setBusy(false)
      setState((prev) => afterRefresh(prev, r))
    })
    // `live` is one stable object: the controller it hands out is its own state
  }, [ctx, session, live])
  useEffect(() => {
    load()
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') load()
    }, REFRESH_MS)
    return () => {
      clearInterval(timer)
      live.abort()
    }
  }, [load, live])
  return [state, load, busy]
}

type CardProps = { ctx: ClientCtx; t: T; panel?: boolean; sessionId?: string }

/**
 * The card, drawn afresh for each session: what it read, its page, the open
 * record and its notice belong to the session they were for, so a tab that
 * moves to another session never shows (or switches) with the last one's state.
 */
export function StatsCard(props: CardProps): ReactNode {
  return h(Card, { key: props.sessionId ?? '', ...props })
}

function Card(props: CardProps): ReactNode {
  const { t } = props
  const [state, reload, busy] = useOverview(props.ctx, props.sessionId)
  const [range, setRange] = useState<Range>('today')
  // the two logs are read one at a time: side by side, each pushed the other
  // out of view and neither could carry its own width
  const [logTab, setLogTab] = useState<LogTab>('records')
  // the records table reads its own source; a refresh starts it over rather than patching the rows it had
  const [reloadKey, setReloadKey] = useState(0)
  const refresh = useCallback((): void => {
    reload()
    setReloadKey((n) => n + 1)
  }, [reload])
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null)
  const cardClass = `pgw-card${props.panel ? ' pgw-card--panel' : ''}`
  const ready = state.status === 'ready' ? state.data : undefined
  // Which half is installed. The tag names it for either one — a dispatcher
  // install is the default, not the absence of a layer — and its hover says
  // what that layer can and cannot see.
  const layer = ready?.intercept === 'stream' ? 'stream' : 'dispatcher'
  // clearing is for every session's history, so it sits on the plugin's own card only
  const resettable = !props.panel && ready !== undefined
  const head = h(
    'div',
    { className: 'pgw-head' },
    h(
      'div',
      { className: 'pgw-head__main' },
      props.panel ? null : h('h3', { className: 'pgw-title' }, t('card.title')),
      // the session tab: this session's own switch; the global state only when it is off
      props.sessionId && ready && typeof ready.sessionMasking === 'boolean'
        ? h(SessionSwitch, {
            ctx: props.ctx,
            t,
            session: props.sessionId,
            on: ready.sessionMasking,
            ...(ready.version !== undefined ? { version: ready.version } : {}),
            onDone: (message) => {
              setNotice(message === null ? null : { text: message, ok: false })
              reload()
            },
          })
        : null,
      ready && (!props.sessionId || !ready.active) ? h(Tag, { tone: ready.active ? 'success' : 'warning' }, t(ready.active ? 'card.on' : 'card.off')) : null,
      props.sessionId && ready && ready.sessionMasking === undefined ? h(Tag, { tone: 'outline' }, t('panel.session')) : null,
      // the layer is named where the counts come from: a switch that does not
      // apply there is otherwise only visible in the log (docs/adr/0040)
      ready
        ? h(
            Tag,
            { tone: layer === 'stream' ? 'warning' : 'outline', title: t(layer === 'stream' ? 'card.layerStreamHint' : 'card.layerDispatcherHint') },
            t('card.layer', { layer: t(layer === 'stream' ? 'layer.stream' : 'layer.dispatcher') }),
          )
        : null,
      // the value table is shared by every session, so it is told on the plugin's own card only
      ready && !props.panel ? h('span', { className: 'pgw-meta', title: t('card.valuesHint') }, t('card.values', { n: ready.values })) : null,
      ready && !ready.record ? h('span', { className: 'pgw-meta' }, t('card.memoryOnly')) : null,
    ),
    h(
      'div',
      { className: 'pgw-head__actions' },
      ready
        ? h(SegmentedControl<Range>, {
            id: `pgw-range-${props.sessionId ?? 'all'}`,
            label: t('card.range'),
            value: range,
            options: RANGES.map((r) => ({ value: r, label: t(`range.${r}` as Key) })),
            onChange: setRange,
          })
        : null,
      h(Button, { variant: 'ghost', size: 'sm', disabled: busy, title: t('card.refresh'), 'aria-label': t('card.refresh'), onClick: refresh }, h(IconRefreshOutlineRegular, { size: 14 })),
      resettable
        ? h(ResetButton, {
            ctx: props.ctx,
            t,
            onDone: (text, ok) => {
              setNotice({ text, ok })
              refresh()
            },
          })
        : null,
    ),
  )
  const flash = notice ? h('div', { className: `pgw-flash${notice.ok ? '' : ' pgw-flash--error'}`, role: 'status' }, notice.text) : null
  // a refresh that failed: the figures below are the last ones read, and say so
  const stale =
    state.status === 'ready' && state.stale
      ? h('div', { className: 'pgw-notice pgw-notice--error', role: 'status' }, h(IconWarningOutlineRegular, { size: 14, className: 'pgw-notice__icon' }), h('span', null, t('card.stale', { reason: failureText(state.stale, t) })))
      : null
  const sessionOff =
    props.sessionId && ready?.sessionMasking === false
      ? h('div', { className: 'pgw-notice', role: 'status' }, h(IconWarningOutlineRegular, { size: 14, className: 'pgw-notice__icon' }), h('span', null, t('session.offNotice')))
      : null
  if (!ready) {
    const words = state.status === 'error' ? `${t('card.unavailable')} ${t('card.reason', { reason: failureText(state.failure, t) })}` : t('card.loading')
    return h('section', { className: cardClass }, head, h('div', { className: 'pgw-empty pgw-empty--block' }, words))
  }
  const o = ready
  const totals = o.stats[range]
  const viewable = new Set(o.vendorView ? (o.views ?? []) : [])
  // Both logs stay mounted and the inactive one is hidden, not torn down: the
  // records table may hold a scanned snapshot and a page the reader is on, and
  // switching tabs must not walk the day files again
  const scope = props.sessionId ?? 'all'
  const tabId = (tab: LogTab): string => `pgw-log-tab-${tab}-${scope}`
  const panelId = (tab: LogTab): string => `pgw-log-panel-${tab}-${scope}`
  // A host that sends no outbound list gets no tabs at all, so the records
  // panel is then not a tab panel: a `tabpanel` naming a tab that is not drawn
  // is a broken reference for a screen reader.
  const tabbed = o.outbound !== undefined
  const panel = (tab: LogTab, node: ReactNode): ReactNode =>
    h(
      'div',
      {
        id: panelId(tab),
        ...(tabbed ? { role: 'tabpanel', 'aria-labelledby': tabId(tab) } : {}),
        hidden: tabbed && logTab !== tab,
        className: 'pgw-log__panel',
      },
      node,
    )
  const recordsPanel = panel(
    'records',
    h(RecordsSection, {
      ctx: props.ctx,
      t,
      range,
      recent: o.recent,
      recordOn: o.record !== false,
      timeZone: o.timeZone,
      reloadKey,
      viewable,
      empty: props.sessionId
        ? h('div', { className: 'pgw-empty pgw-empty--block pgw-empty--diagram' }, h(PrincipleDiagram, { t }))
        : undefined,
      ...(props.sessionId !== undefined ? { sessionId: props.sessionId } : {}),
    }),
  )
  const outboundPanel =
    o.outbound === undefined
      ? null
      : panel('outbound', h(OutboundSection, { t, snapshot: o.outbound, scoped: props.sessionId !== undefined, heading: false }))
  return h(
    'section',
    { className: cardClass },
    head,
    stale,
    flash,
    sessionOff,
    h(Notices, { t, items: warnings(o, totals) }),
    h(Kpis, { totals, t, ...(typeof o.restoreLog === 'boolean' ? { restoreLog: o.restoreLog } : {}) }),
    // the outbound numbers sit right under the sums: three figures, no detail,
    // because this card is usually in the background (docs/adr/0043)
    o.outbound !== undefined ? h(OutboundKpis, { t, snapshot: o.outbound }) : null,
    h(
      'div',
      { className: 'pgw-dists' },
      h(Dist, { t, title: t('dist.kind'), data: totals.kinds, others: t('dist.others.kind'), empty: t('dist.empty'), field: 'kind' }),
      h(Dist, { t, title: t('dist.finder'), data: totals.finders, others: t('dist.others.finder'), empty: t('dist.empty'), field: 'finder' }),
      h(Dist, { t, title: t('dist.host'), data: totals.hosts, others: t('dist.others.host'), empty: t('dist.empty') }),
    ),
    // the figure in the outbound row says how many destinations there were:
    // this says which ones, without sending the reader down to the tab below
    // (docs/adr/0043)
    o.outbound !== undefined ? h(OutboundTargets, { t, snapshot: o.outbound, scoped: props.sessionId !== undefined }) : null,
    // one list at a time: the records table needs the width for its columns,
    // and the outbound list for its targets
    o.outbound === undefined
      ? null
      : h(SegmentedTabs<LogTab>, {
          items: [
            { value: 'records', label: t('tab.records'), id: tabId('records'), panelId: panelId('records') },
            { value: 'outbound', label: t('tab.outbound'), id: tabId('outbound'), panelId: panelId('outbound') },
          ],
          value: logTab,
          onChange: setLogTab,
          label: t('tab.label'),
          size: 'sm',
          className: 'pgw-log__tabs',
        }),
    // the counts above cover every day on disk, so the table reads the day
    // files for the range and reaches records the memory no longer holds
    recordsPanel,
    // the outbound list is this process's own, not the range's — and on a
    // session's tab it is that session's share of it. A host that does not send
    // one (an older version) has no tab for it at all
    o.outbound !== undefined ? outboundPanel : null,
  )
}
