/** Complementary phone detection with bounded formatting and local evidence. */
import { nameWords } from './checks.ts'
import type { Found } from './ids.ts'

// These are plausible national lengths, not a complete numbering-plan database.
const COUNTRIES: Readonly<Record<string, readonly [number, number]>> = {
  '1': [10, 10], '7': [10, 10], '20': [9, 10], '27': [9, 9],
  '30': [10, 10], '31': [9, 9], '32': [8, 9], '33': [9, 9],
  '34': [9, 9], '39': [6, 11], '41': [9, 9], '43': [7, 13],
  '44': [10, 10], '45': [8, 8], '46': [7, 10], '47': [8, 8],
  '48': [9, 9], '49': [7, 11], '52': [10, 10], '55': [10, 11],
  '60': [8, 10], '61': [9, 9], '62': [8, 12], '63': [10, 10],
  '64': [8, 10], '65': [8, 8], '66': [8, 9], '81': [9, 10],
  '82': [8, 10], '84': [9, 10], '86': [10, 11], '90': [10, 10],
  '91': [10, 10], '351': [9, 9], '353': [7, 9], '358': [7, 10],
  '380': [9, 9], '420': [9, 9], '852': [8, 8], '853': [8, 8],
  '886': [8, 9], '971': [8, 9], '972': [8, 9],
}
const PHONE_WORDS = new Set('phone phones mobile mobiles tel telephone cell cellphone call contact contacts fax sms whatsapp msisdn'.split(' '))
const OTHER_WORDS = new Set('id ids uid uuid guid identifier order invoice ticket transaction run trace request session job batch tracking serial reference ref account acct iban card payment receipt bill version build model timestamp date time price cost amount balance total quantity count usd eur gbp cny rmb jpy ext extension'.split(' '))
const PHONE_MARKS = ['手机', '電話', '电话', '联系', '聯繫', '联络', '聯絡', '传真', '傳真']
const OTHER_MARKS = ['订单', '訂單', '编号', '編號', '单号', '單號', '流水', '工单', '运单', '账单', '账号', '帐号', '账户', '发票', '版本', '时间', '日期', '金额', '价格', '余额']
const digit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9'
const formatChar = (c: string): boolean => digit(c) || ' -()\t\u00a0'.includes(c)

/** The nearest field or prose cue wins; a distant phone label cannot bless an ID. */
function evidence(text: string, start: number): { phone: boolean; other: boolean } {
  const before = text.slice(Math.max(0, start - 64), start).split(/[\r\n,;{}]/).at(-1) as string
  let phone = -1
  let other = -1
  for (const m of before.matchAll(/(?<![A-Za-z0-9_.-])[A-Za-z][A-Za-z0-9_.-]{0,63}|[\u4e00-\u9fff]{1,16}|[#$€£¥￥]/g)) {
    const words = nameWords(m[0])
    if (words.some((w) => PHONE_WORDS.has(w)) || PHONE_MARKS.some((w) => m[0].includes(w))) phone = m.index + m[0].length
    if (words.some((w) => OTHER_WORDS.has(w)) || OTHER_MARKS.some((w) => m[0].includes(w)) || /^[#$€£¥￥]$/.test(m[0])) other = m.index + m[0].length
    if (words.some((w) => ['no', 'number', 'num'].includes(w)) && (phone < 0 || m.index - phone > 24)) other = m.index + m[0].length
  }
  // An invalid marked extension must not be retried as a separate telephone number.
  if (/(?:\bx|分机|分機|转)[ \t:=.]{0,8}$/i.test(before)) other = before.length
  return { phone: phone >= 0 && before.length - phone <= 24 && phone > other, other: other >= 0 && other >= phone }
}

/** Parentheses may enclose one area-code group, never an arbitrary expression. */
function groups(raw: string): string[] | undefined {
  const body = raw.startsWith('+') ? raw.slice(1) : raw
  if (!digit(body[0]) && body[0] !== '(') return undefined
  const paren = body.match(/\([0-9]{2,4}\)/g)
  if ((body.includes('(') || body.includes(')')) && (paren?.length !== 1 || /[()]/.test(body.replace(paren[0], '')))) return undefined
  if (/-[ \t\u00a0]*-|-[ \t\u00a0]*$|\([ \t\u00a0]|[ \t\u00a0]\)/.test(body)) return undefined
  return body.split(/[ ()\t\u00a0-]+/).filter(Boolean)
}

function international(ds: string): boolean {
  for (let n = 1; n <= 3; n++) {
    const code = ds.slice(0, n)
    const limits = COUNTRIES[code]
    if (!limits) continue
    const national = ds.slice(n)
    if (national.length < limits[0] || national.length > limits[1] || (code !== '39' && national[0] === '0')) return false
    if (code === '1') return /^[2-9]\d{2}[2-9]\d{6}$/.test(national)
    if (code === '86') return /^1[3-9]\d{9}$/.test(national) || /^[2-9]\d{9,10}$/.test(national)
    return true
  }
  return false
}

/** Without a country code, only familiar groupings with a nearby label qualify. */
function domestic(parts: string[], ds: string): boolean {
  const lens = parts.map((p) => p.length).join('-')
  if (/^1[3-9]\d{9}$/.test(ds)) return ['11', '3-4-4', '3-8'].includes(lens)
  if (/^0(?:10|2\d|[3-9]\d{2})[2-9]\d{6,7}$/.test(ds)) {
    const area = ds.startsWith('010') || /^02/.test(ds) ? 3 : 4
    if (parts.length === 1 || parts[0]?.length === area) return true
  }
  if (/^[2-9]\d{2}[2-9]\d{6}$/.test(ds) && ['3-3-4', '3-7'].includes(lens)) return true
  if (/^0[1-9]\d{8}$/.test(ds) && lens === '2-2-2-2-2') return true
  if (!/^0[1-9]\d{6,10}$/.test(ds) || parts.length < 2 || parts.length > 3) return false
  const area = parts[0]?.length ?? 0
  const subscriber = ds.length - area
  return area >= 2 && area <= 5 && subscriber >= 6 && subscriber <= 8 && parts.slice(1).every((p) => p.length >= 3)
}

const EXTENSION_MARK = /^[ \t\u00a0]{0,8}(?:ext(?:ension)?\.?|x|分机|分機|转)(?=[ \t:=.0-9]|$)/i
const EXTENSION_VALUE = /^[ \t\u00a0]{0,8}(?:ext(?:ension)?\.?|x|分机|分機|转)[ \t]{0,4}[:=.]?[ \t]{0,4}[0-9]{1,6}[A-Za-z]?(?![A-Za-z0-9_-])/i
const EXTENSION_DIGITS = /^[ \t\u00a0]{0,8}(?:ext(?:ension)?\.?|x|分机|分機|转)[ \t]{0,4}[:=.]?[ \t]{0,4}[0-9]/i

/** Extensions require an explicit marker and at most six digits. */
function extension(text: string, end: number): number {
  const after = text.slice(end, end + 40)
  if (!EXTENSION_MARK.test(after)) return end
  // Extensions are numeric, with at most one trailing letter (12A is a real PBX shape).
  const match = EXTENSION_VALUE.exec(after)
  if (match) return end + match[0].length
  // A marker with no digits at all is prose ("extension list", a truncated "ext.");
  // the number itself stays a candidate instead of disappearing with it.
  if (!EXTENSION_DIGITS.test(after)) return end
  // Digits that are not a valid 1-6 digit extension make the whole candidate
  // ambiguous: dropping it is the old behavior and avoids masking a fragment
  // of a longer numeric run.
  return -1
}

function edges(text: string, start: number, end: number, rejectCurrency: boolean): boolean {
  if (/[A-Za-z0-9_+./#@$€£¥￥-]/.test(text[start - 1] ?? '') || /[A-Za-z0-9_+/@=$€£¥￥%-]/.test(text[end] ?? '')) return false
  if ((text[end] === '.' || text[end] === ':') && /[A-Za-z0-9_]/.test(text[end + 1] ?? '')) return false
  const after = text.slice(end, end + 24)
  // A measured quantity is never a phone, whatever its digits.
  if (/^[ \t\u00a0]{0,8}(?:%|ms|milliseconds?|seconds?|minutes?|hours?|days?)(?![A-Za-z])/i.test(after)) return false
  // A currency suffix may be a price, not a number: only a plain mainland mobile
  // keeps its baseline behavior (手机 … 元), where 元 follows a labelled phone.
  return !rejectCurrency || !/^[ \t\u00a0]{0,8}(?:USD|EUR|GBP|CNY|RMB|JPY|元|美元|欧元|円)(?![A-Za-z])/i.test(after)
}

/** A legacy match must not be a piece of a larger numeric-format run. */
function numericNeighbor(text: string, start: number, end: number): boolean {
  if (digit(text[start - 1]) || digit(text[end])) return true
  // A digit before the match is the tail of a longer number: "+999 138…",
  // "00000000 138…". A tab or newline is a field boundary, not a separator.
  let at = start - 1
  let count = 0
  while (count < 64 && at >= 0 && (text[at] === ' ' || text[at] === '\u00a0')) {
    at--
    count++
  }
  // A saturated formatting window is ambiguous, not permission to mask a fragment.
  if (count >= 64) return true
  if (count > 0 && digit(text[at])) return true
  // A parenthesised number after spaces is one grouped number: "138… (0000)".
  count = 0
  at = end
  while (count < 64 && at < text.length && (text[at] === ' ' || text[at] === '\u00a0')) {
    at++
    count++
  }
  if (count >= 64) return true
  return text[at] === '(' && digit(text[at + 1])
}

/** Legacy formats keep no-cue coverage, but cannot revive rejected runs or extensions. */
export function phoneContextAllowed(text: string, start: number, end: number): boolean {
  const extended = extension(text, end)
  return extended >= 0 && !evidence(text, start).other && !numericNeighbor(text, start, extended) &&
    !trailingFragment(text, extended) && edges(text, start, extended, true)
}

/**
 * A phone-length digit run right after spaces is the same number written with
 * separators, unless it is a complete phone of its own. A tab or newline is a
 * field boundary, not a grouping separator.
 */
function trailingFragment(text: string, end: number): boolean {
  let at = end
  while (at < text.length && (text[at] === ' ' || text[at] === '\u00a0')) at++
  if (at >= text.length) return false
  // A parenthesised number after spaces is one grouped number: "138… (0000)".
  if (text[at] === '(') return digit(text[at + 1])
  if (at === end || !digit(text[at])) return false
  let run = ''
  while (at < text.length && digit(text[at])) {
    run += text[at]
    at++
  }
  if (run.length < 6) return false
  return !/^1[3-9]\d{9}$/.test(run)
}

/** Whether text[start:end] already is one complete number: a space after it starts the next one. */
function completeRun(text: string, start: number, end: number): boolean {
  if (end <= start) return false
  const raw = text.slice(start, end)
  const parts = groups(raw)
  if (!parts) return false
  const ds = parts.join('')
  if (ds.length < 6 || ds.length > 15) return false
  return raw.startsWith('+') ? international(ds) : domestic(parts, ds)
}

/** All spans refer to original UTF-16 offsets, including the plus and grouping. */
export function phoneSpans(text: string): Found[] {
  if (!/[0-9]/.test(text)) return []
  const out: Found[] = []
  for (let i = 0; i < text.length;) {
    if (!digit(text[i]) && text[i] !== '+' && !(text[i] === '(' && digit(text[i + 1]))) { i++; continue }
    const start = i
    if (text[i] === '+') i++
    let end = i
    let depth = 0
    let digits = 0
    // Consume oversized or rejected runs whole, rather than retrying numeric suffixes.
    // A space after a complete number starts the next run: one space-separated
    // list must not swallow the numbers behind its first entry.
    while (i < text.length && formatChar(text[i] as string)) {
      if (text[i] === ')' && depth === 0) break
      if ((text[i] === ' ' || text[i] === '\t' || text[i] === '\u00a0') && digits >= 6 && digits <= 15 && completeRun(text, start, end)) break
      if (text[i] === '(') depth++
      if (text[i] === ')') depth--
      if (digit(text[i])) digits++
      if (digit(text[i]) || text[i] === ')') end = i + 1
      i++
    }
    if (i === start) i++
    if (end - start > 64 || end <= start) continue
    const raw = text.slice(start, end)
    const parts = groups(raw)
    if (!parts) continue
    const ds = parts.join('')
    // A run shorter than any supported number cannot be a phone; skip the
    // context scan, which is the expensive part on digit-dense text.
    if (ds.length < 6) continue
    // No cue can turn a value into a domestic shape it does not have; the
    // context scan is the expensive part, so run it only for such shapes.
    if (!raw.startsWith('+') && !/^(?:1[3-9]\d{9}|0(?:10|2\d|[3-9]\d{2})[2-9]\d{6,7}|[2-9]\d{2}[2-9]\d{6}|0[1-9]\d{6,10})$/.test(ds)) continue
    const cue = evidence(text, start)
    if (ds.length > 15 || cue.other) continue
    if (raw.startsWith('+') ? !international(ds) : !cue.phone || !domestic(parts, ds)) continue
    // A JSON numeric scalar is not a phone, even under a telephone-named key.
    if (/^\d+$/.test(raw) && /(?:"[ \t]*:|\[)[ \t]*$/.test(text.slice(Math.max(0, start - 64), start))) continue
    end = extension(text, end)
    if (end < 0 || trailingFragment(text, end) || !edges(text, start, end, raw.startsWith('+') || !/^1[3-9]\d{9}$/.test(ds))) continue
    i = Math.max(i, end)
    out.push({ start, end, kind: 'PHONE', by: 'rule' })
  }
  return out
}
