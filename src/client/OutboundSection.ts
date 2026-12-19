/**
 * The outbound list on the statistics card (docs/adr/0043): what this process
 * opened through the global dispatcher, per destination. It is a record, not a
 * gate: nothing here can block a request, and the list belongs to this process,
 * so a restart starts it over.
 */
import { createElement as h, Fragment, useId, useState } from 'react'
import type { ReactNode } from 'react'

import type { OutboundHostRow, OutboundRecentRow, OutboundSnapshot, OutboundVerdict } from '../outbound.ts'
import type { Key, T } from './locales.ts'
import { bytesText, outboundHostTotal, targetList, TARGETS_SHOWN } from './view.ts'

/** What a verdict means, on hover where the word alone could be read as "held secrets" (path, not hits). */
function verdictHint(t: T, verdict: OutboundVerdict): string | undefined {
  return verdict === 'masked' || verdict === 'stream' ? t('outbound.verdictHint') : undefined
}

/** The verdicts in a fixed order, so a row does not move when one count changes. */
const VERDICTS: readonly OutboundVerdict[] = ['masked', 'stream', 'egress', 'passed', 'refused']

const VERDICT_KEYS: Record<OutboundVerdict, Key> = {
  masked: 'outbound.verdict.masked',
  stream: 'outbound.verdict.stream',
  egress: 'outbound.verdict.egress',
  passed: 'outbound.verdict.passed',
  refused: 'outbound.verdict.refused',
}

/** What the card names: the host keeps more, but this list stays one screen. */
const PATHS_SHOWN = 3
const RECENT_SHOWN = 10

/**
 * The identity of one row of the latest requests. Two requests to the same
 * path in the same millisecond are the same four fields, so the second one
 * takes a suffix: unique keys, and a row that only moved down keeps the key it
 * had.
 */
export function rowKey(row: OutboundRecentRow, seen: Map<string, number>): string {
  const base = `${row.at}:${row.host}:${row.method}:${row.path}`
  const nth = seen.get(base) ?? 0
  seen.set(base, nth + 1)
  return nth === 0 ? base : `${base}#${nth}`
}

/** A time as the list shows it: HH:MM today, MM-DD HH:MM before, in this page's own zone. */
function clockOf(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** The methods of a destination, most used first, at most three, the rest counted. */
function methodsOf(row: OutboundHostRow): { shown: Array<[string, number]>; rest: number } {
  const all = Object.entries(row.methods)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const shown = all.slice(0, 3)
  return { shown, rest: all.length - shown.length }
}

/** The heads of the destination table, the same grid as each row; for the eye only. */
function OutboundHead(props: { t: T }): ReactNode {
  const { t } = props
  return h(
    'div',
    { className: 'pgw-outbound__row pgw-outbound__row--head', 'aria-hidden': true },
    h('span', null, t('outbound.col.host')),
    // The head keeps the same cells as a row, hidden by the same rule: a head
    // that drops cells the rows keep would put its labels over the wrong
    // columns on a narrow window.
    h('span', { className: 'pgw-outbound__methods' }, t('outbound.col.method')),
    h('span', { className: 'pgw-outbound__num' }, t('outbound.col.requests')),
    h('span', { className: 'pgw-outbound__num pgw-outbound__bytes', title: t('outbound.bytesHint') }, t('outbound.col.bytes')),
    h('span', { title: t('outbound.verdictHint') }, t('outbound.col.verdict')),
    h('span', { className: 'pgw-outbound__num' }, t('outbound.col.last')),
  )
}

/**
 * The destinations under the masking sums (docs/adr/0043: added 2026-12-18).
 * The figure above the distributions says how many destinations there were;
 * this answers "which ones" without making the reader open the outbound tab.
 * The rows are the same hosts the tab's table draws, busiest first, and a
 * target past the tracker's 64-host cap is named by the count line rather than
 * dropped silently. The first eight fit in a background card; the rest sit
 * behind one button so a card that is usually scrolled past stays short.
 */
export function OutboundTargets(props: { t: T; snapshot: OutboundSnapshot; scoped?: boolean }): ReactNode {
  const { t, snapshot, scoped = false } = props
  // a boolean toggle rather than relying on the component's identity: the
  // card refreshes its snapshot every 15s and the open state must survive it
  const [all, setAll] = useState(false)
  const { shown, hidden, total } = targetList(snapshot, all)
  const listId = useId()
  const hintId = useId()
  const hint = t(scoped ? 'targets.hintSession' : 'targets.hint')
  const title = t(scoped ? 'targets.titleSession' : 'targets.title')
  const rows = shown.map((row) =>
    h(
      'li',
      { className: 'pgw-targets__item', key: row.host, 'aria-label': t('targets.rowAria', { host: row.host, n: row.n.toLocaleString() }) },
      h('span', { className: 'pgw-targets__host pgw-mono', title: row.host }, row.host),
      h('span', { className: 'pgw-targets__n', title: t('outbound.col.requests') }, row.n.toLocaleString()),
    ),
  )
  return h(
    'section',
    { className: 'pgw-targets', 'aria-label': title, 'aria-describedby': hintId },
    h(
      'div',
      { className: 'pgw-targets__head' },
      h('span', { className: 'pgw-section__title' }, title),
      h(
        'span',
        { className: 'pgw-meta pgw-targets__summary', title: hint },
        t(snapshot.dropped.capped ? 'targets.summaryAtLeast' : 'targets.summary', { n: total.toLocaleString() }),
      ),
      // the hint is also what a screen reader hears, not only a hover title
      h('span', { id: hintId, className: 'pgw-sr' }, hint),
    ),
    total === 0
      ? h('div', { className: 'pgw-empty' }, t(scoped ? 'targets.emptySession' : 'targets.empty'))
      : h(
          Fragment,
          null,
          h(
            'div',
            { className: 'pgw-targets__table' },
            h(
              'div',
              { className: 'pgw-targets__row pgw-targets__row--head', 'aria-hidden': true },
              h('span', null, t('outbound.col.target')),
              h('span', { className: 'pgw-targets__n', title: t('targets.col.requestsHint') }, t('outbound.col.requests')),
            ),
            h('ul', { className: 'pgw-targets__list', id: listId, 'aria-label': title }, rows),
          ),
          snapshot.dropped.hosts > 0
            ? h(
                'div',
                { className: 'pgw-meta' },
                t(snapshot.dropped.capped ? 'targets.droppedAtLeast' : 'targets.dropped', {
                  n: snapshot.dropped.hosts.toLocaleString(),
                  requests: snapshot.dropped.requests.toLocaleString(),
                }),
              )
            : null,
          snapshot.hosts.length > TARGETS_SHOWN
            ? h(
                // a native button: it carries the expanded state, which the shell's
                // Button slice does not declare (fold and filter heads do the same)
                'button',
                { type: 'button', className: 'pgw-targets__more', 'aria-expanded': all, 'aria-controls': listId, onClick: () => setAll((was) => !was) },
                all ? t('targets.less') : t('targets.more', { n: hidden }),
              )
            : null,
        ),
  )
}

/** The heads of the latest-request table. */
function RecentHead(props: { t: T }): ReactNode {
  const { t } = props
  return h(
    'div',
    { className: 'pgw-outbound__row pgw-outbound__row--recent pgw-outbound__row--head', 'aria-hidden': true },
    h('span', null, t('outbound.col.time')),
    h('span', { className: 'pgw-outbound__method' }, t('outbound.col.method')),
    h('span', null, t('outbound.col.target')),
    h('span', null, t('outbound.col.path')),
    h('span', { title: t('outbound.verdictHint') }, t('outbound.col.verdict')),
  )
}

/** One destination: the totals, the ways it was handled and its hottest paths. */
function OutboundHostItem(props: { t: T; row: OutboundHostRow }): ReactNode {
  const { t, row } = props
  const { shown, rest } = methodsOf(row)
  const methods = shown.map(([method, n]) => `${method} ${n.toLocaleString()}`)
  if (rest > 0) methods.push(t('outbound.methodsMore', { n: rest }))
  // Requests whose method did not fit the row's own map: counted here so the
  // methods shown and the request count cannot be read as disagreeing
  // (docs/adr/0043).
  if (row.methodsOther > 0) methods.push(t('outbound.methodsOther', { n: row.methodsOther.toLocaleString() }))
  const verdicts = VERDICTS.map((verdict) => ({ verdict, n: row.verdicts[verdict] })).filter(({ n }) => n > 0)
  return h(
    'li',
    { className: 'pgw-outbound__item' },
    h(
      'div',
      { className: 'pgw-outbound__row' },
      h('span', { className: 'pgw-outbound__host pgw-mono', title: row.host }, row.host),
      h('span', { className: 'pgw-outbound__methods', title: methods.join(' · ') }, methods.join(' · ')),
      h('span', { className: 'pgw-outbound__num', title: t('outbound.col.requests') }, row.n.toLocaleString()),
      h('span', { className: 'pgw-outbound__num pgw-outbound__bytes', title: t('outbound.bytesHint') }, bytesText(row.bytes)),
      h(
        'span',
        { className: 'pgw-outbound__verdicts' },
        verdicts.map(({ verdict, n }) =>
          h(
            'span',
            { key: verdict, className: `pgw-outbound__verdict pgw-outbound__verdict--${verdict}`, title: verdictHint(t, verdict) },
            `${t(VERDICT_KEYS[verdict])} ${n.toLocaleString()}`,
          ),
        ),
      ),
      h('span', { className: 'pgw-outbound__num pgw-outbound__time', title: row.lastAt }, clockOf(row.lastAt)),
    ),
    row.paths.length === 0
      ? null
      : h(
          'div',
          { className: 'pgw-outbound__paths' },
          h('span', { className: 'pgw-outbound__paths-label' }, t('outbound.paths')),
          row.paths.slice(0, PATHS_SHOWN).map((p) =>
            h('span', { key: `${p.method} ${p.path}`, className: 'pgw-outbound__path pgw-mono', title: `${p.method} ${p.path}` }, `${p.method} ${p.path} ${p.n.toLocaleString()}`),
          ),
          // three of up to eight kept per destination: saying how many are
          // behind them keeps "the hottest paths" from reading as "all of
          // them" (docs/adr/0043)
          row.paths.length > PATHS_SHOWN ? h('span', { className: 'pgw-outbound__paths-more' }, t('outbound.pathsMore', { n: row.paths.length - PATHS_SHOWN })) : null,
        ),
  )
}

/** One request from the recent list. */
function OutboundRecentItem(props: { t: T; row: OutboundRecentRow }): ReactNode {
  const { t, row } = props
  return h(
    'li',
    { className: 'pgw-outbound__item' },
    h(
      'div',
      { className: 'pgw-outbound__row pgw-outbound__row--recent' },
      h('span', { className: 'pgw-outbound__time', title: row.at }, clockOf(row.at)),
      h('span', { className: 'pgw-outbound__method pgw-mono' }, row.method),
      h('span', { className: 'pgw-outbound__host pgw-mono', title: row.host }, row.host),
      h('span', { className: 'pgw-outbound__path pgw-mono', title: row.path }, row.path),
      h(
        'span',
        { className: 'pgw-outbound__verdicts' },
        h('span', { className: `pgw-outbound__verdict pgw-outbound__verdict--${row.verdict}`, title: verdictHint(t, row.verdict) }, t(VERDICT_KEYS[row.verdict])),
      ),
    ),
  )
}

/**
 * The outbound list: what left this process, where it went and how it was
 * handled. On a session's tab the same list holds that session's own share, so
 * the heading and the note name which of the two is being read.
 */
export function OutboundSection(props: { t: T; snapshot: OutboundSnapshot; scoped?: boolean; heading?: boolean }): ReactNode {
  const { t, snapshot, scoped = false, heading = true } = props
  const recent = snapshot.recent.slice(0, RECENT_SHOWN)
  const seen = new Map<string, number>()
  return h(
    'div',
    { className: 'pgw-outbound' },
    h(
      'div',
      { className: 'pgw-outbound__head' },
      heading ? h('span', { className: 'pgw-section__title' }, t(scoped ? 'outbound.titleSession' : 'outbound.title')) : null,
      h('span', { className: 'pgw-meta' }, t(scoped ? 'outbound.noteSession' : 'outbound.note')),
      h(
        'span',
        { className: 'pgw-meta pgw-outbound__summary' },
        // the same total the figure above the list uses: the rows drawn plus
        // the destinations that had no room. Past the name cap that total is a
        // floor, and the line says so rather than claiming a count it cannot
        // know (docs/adr/0043)
        t(snapshot.dropped.capped ? 'outbound.summaryAtLeast' : 'outbound.summary', {
          hosts: outboundHostTotal(snapshot).toLocaleString(),
          requests: snapshot.requests.toLocaleString(),
          since: clockOf(snapshot.since),
        }),
      ),
    ),
    snapshot.hosts.length === 0
      ? h('div', { className: 'pgw-empty pgw-empty--block' }, t(scoped ? 'outbound.emptySession' : 'outbound.empty'))
      : h(
          'div',
          { className: 'pgw-outbound__table' },
          h(OutboundHead, { t }),
          h(
            'ul',
            { className: 'pgw-outbound__list', 'aria-label': t(scoped ? 'outbound.titleSession' : 'outbound.title') },
            snapshot.hosts.map((row) => h(OutboundHostItem, { key: row.host, t, row })),
          ),
        ),
    snapshot.dropped.hosts > 0
      ? h(
          'div',
          { className: 'pgw-meta' },
          t(snapshot.dropped.capped ? 'outbound.droppedHostsAtLeast' : 'outbound.droppedHosts', {
            n: snapshot.dropped.hosts.toLocaleString(),
            requests: snapshot.dropped.requests.toLocaleString(),
            bytes: bytesText(snapshot.dropped.bytes),
          }),
        )
      : null,
    h(
      'div',
      { className: 'pgw-outbound__recent' },
      h('div', { className: 'pgw-section__title' }, t('outbound.recent')),
      recent.length === 0
        ? h('div', { className: 'pgw-empty' }, t('outbound.recentEmpty'))
        : h(
            'div',
            { className: 'pgw-outbound__table' },
            h(RecentHead, { t }),
            h(
              'ul',
              { className: 'pgw-outbound__list', 'aria-label': t('outbound.recent') },
              // the index keeps parallel requests to one path — the same
              // millisecond, host, method and path — apart without making
              // every row below a new one look new as well
              recent.map((row) => h(OutboundRecentItem, { key: rowKey(row, seen), t, row })),
            ),
          ),
    ),
  )
}
