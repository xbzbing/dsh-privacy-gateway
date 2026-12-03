import { BIP39_ENGLISH } from './bip39-english.ts'
import type { Found } from './ids.ts'

const WORDS = new Set(BIP39_ENGLISH)
const COUNTS = new Set([12, 15, 18, 21, 24, 25])
const MAX_PHRASE_CHARS = 768
const MAX_GAP_CHARS = 64
const MAX_CUE_GAP = 96

// A cue must lead directly to a value, not to a later paragraph or JSON member.
const CUE = /(?<![A-Za-z0-9])(?:seed(?:[_ \t-]{0,3}(?:phrase|words))?|mnemonic(?:[_ \t-]{0,3}(?:phrase|words))?|recovery(?:[_ \t-]{0,3}(?:phrase|words|seed(?:[_ \t-]{0,3}(?:phrase|words))?))?)(?![A-Za-z0-9_])|助记词|助記詞|シード(?:フレーズ)?|ニーモニック(?:フレーズ)?|リカバリーフレーズ|復元フレーズ|(?:시드|니모닉)(?:[ \t]{0,3}(?:구문|문구))?|(?:복구|복원)[ \t]{0,3}(?:구문|문구)/gi
const END_CUE = new RegExp('(?:' + CUE.source + ')$', 'i')
const BRIDGE = /^(?:["'`](?=[ \t]{0,8}[:=：]))?[ \t\r\n\u3000]{0,32}(?:(?:is\b|are\b|为|為|是|は|です|는|은)[ \t\r\n\u3000]{0,8})?(?:[:=：][ \t\r\n\u3000]{0,32})?(?:[|>][ \t]{0,8}\r?\n[ \t]{0,16})?(["'`“‘「『])?/i
const QUOTES: Readonly<Record<string, string>> = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’', '「': '」', '『': '』' }
const alpha = (c: string | undefined): boolean => c !== undefined && /[A-Za-z]/.test(c)
const space = (c: string | undefined): boolean => c !== undefined && /\s/.test(c)
const paragraph = (s: string): boolean => /\n[^\S\n]*\n/.test(s)
/** Characters that end a complete phrase in prose: ASCII and CJK punctuation, quotes and brackets. */
const TERMINATORS = new Set(['"', "'", '`', '”', '’', '」', '』', ';', '!', '?', ')', ']', '}', ',', '，', '、', '。', '：', ':', '—', '–', '-'])

/** Drain a rejected lexical run once so its seed words cannot become new cues. */
function nextRun(text: string, start: number): number {
  let at = start
  let newlines = 0
  while (at < text.length && (alpha(text[at]) || space(text[at]))) {
    if (text[at] === '\n') {
      if (++newlines === 2) return at + 1
    } else if (!space(text[at])) newlines = 0
    at++
  }
  if (text[at] === ':' || text[at] === '=' || text[at] === '：') {
    const from = Math.max(start, at - 40)
    const cue = END_CUE.exec(text.slice(from, at).trimEnd())
    if (cue) return from + cue.index
  }
  return at
}

function phraseEnd(text: string, start: number, quote: string | undefined): number | undefined {
  const limit = Math.min(text.length, start + MAX_PHRASE_CHARS)
  let at = start
  let count = 0
  /** End of the last phrase whose word count is supported. */
  let lastEnd: number | undefined
  while (at < limit) {
    const wordStart = at
    while (at < limit && alpha(text[at])) at++
    if (at === limit && at < text.length) return quote === undefined ? lastEnd : undefined
    if (at === wordStart || at - wordStart > 8 || !WORDS.has(text.slice(wordStart, at).toLowerCase())) {
      // A word off the list ends a complete phrase: the prose after a mnemonic
      // must not hide the words before it. A quoted value that does not close
      // at a supported count is a longer string, not a phrase to mask.
      return quote === undefined ? lastEnd : undefined
    }
    // More words than any supported phrase: do not mask a prefix of a longer run.
    if (++count > 25) return undefined
    const end = at
    const gapStart = at
    while (at < limit && space(text[at])) at++
    if (at === limit && at < text.length) return quote === undefined ? lastEnd : undefined
    const gap = text.slice(gapStart, at)
    if (gap.length > MAX_GAP_CHARS) return quote === undefined ? lastEnd : undefined
    if (paragraph(gap)) {
      if (quote === undefined && COUNTS.has(count)) return end
      return quote === undefined ? lastEnd : undefined
    }
    if (COUNTS.has(count)) lastEnd = end
    if (alpha(text[at])) {
      if (quote !== undefined || !COUNTS.has(count)) continue
      // A complete phrase followed by a word that is not on the list ends here;
      // another wordlist word may extend it to a longer supported phrase.
      let next = at
      while (next < limit && alpha(text[next])) next++
      if (next - at <= 8 && WORDS.has(text.slice(at, next).toLowerCase())) continue
      return end
    }
    if (quote !== undefined) return COUNTS.has(count) && text[at] === quote ? end : undefined
    // A longer run that simply ends is not a supported phrase; only a
    // delimiter after unsupported words falls back to the last complete one.
    if (!COUNTS.has(count)) return at >= text.length ? undefined : lastEnd
    if (at === text.length || TERMINATORS.has(text[at] as string)) return end
    if (text[at] === '.' && (at + 1 === text.length || space(text[at + 1]))) return end
    // Any other delimiter still ends a complete value; dropping the phrase
    // because of the character after it would send the words in clear.
    return end
  }
  return quote === undefined && COUNTS.has(count) ? lastEnd : undefined
}

/**
 * Find complete English-wordlist mnemonic candidates after an explicit label.
 * Vocabulary, length and context are not proof of a checksum or a live wallet.
 * Generic recovery formats need not use BIP39 checksums; 25 words are accepted
 * only as a vocabulary-compatible candidate, not as a BIP39-valid mnemonic.
 * Other wordlists, numbered/comma-separated lists and distant prose are outside
 * this scanner's scope. Bare seed needs an assignment/copula or phrase/words
 * suffix because seed itself is in the wordlist. Bounds reject a candidate
 * instead of masking a prefix; rejected lexical runs are drained once linearly.
 */
export function mnemonicSpans(text: string): Found[] {
  const found: Found[] = []
  const cues = new RegExp(CUE.source, CUE.flags)
  for (let cue = cues.exec(text); cue; cue = cues.exec(text)) {
    const after = cue.index + cue[0].length
    const bridge = BRIDGE.exec(text.slice(after, after + MAX_CUE_GAP + 1))
    if (!bridge || bridge[0].length > MAX_CUE_GAP || paragraph(bridge[0])) continue
    if (/^seed/i.test(cue[0]) && !/[:=：]|\b(?:is|are)\b/i.test(bridge[0])) {
      if (cue[0].toLowerCase() === 'seed') continue
      const previous = /\b([A-Za-z]{3,8})[ \t]{1,64}$/.exec(text.slice(Math.max(0, cue.index - 74), cue.index))
      if (previous && WORDS.has(previous[1]!.toLowerCase())) continue
    }
    const start = after + bridge[0].length
    const end = phraseEnd(text, start, bridge[1] === undefined ? undefined : QUOTES[bridge[1]])
    if (end === undefined) {
      cues.lastIndex = Math.max(cues.lastIndex, nextRun(text, start))
      continue
    }
    found.push({ start, end, kind: 'SECRET', by: 'rule' })
    cues.lastIndex = end
  }
  return found
}
