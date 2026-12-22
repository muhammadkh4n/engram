/**
 * Locating a quote in the text it came from. Acceptance is always
 * `quoteOccursIn`, the rule the database trigger shares; this module only
 * finds where an accepted quote sits, so the stored characters are the
 * speaker's own rather than the model's copy of them.
 *
 * `normalizeWithMap` applies the quote rule's steps after NFC (curly quotes
 * become straight, whitespace runs become one space, edge spaces go) and keeps,
 * for every character it emits, the index of the original character it came
 * from. NFC is left out on purpose: composing characters would break the
 * one-to-one map, so a span is located only in text that is already NFC.
 */
import { normalizeQuote } from '../items/quote.js'

const CURLY_SINGLE = /[\u2018\u2019\u201a\u201b]/
const CURLY_DOUBLE = /[\u201c\u201d\u201e\u201f]/
const WHITESPACE = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/

export interface NormalizedText {
  norm: string
  /** `map[i]` is the index in the original text of `norm[i]`. */
  map: number[]
}

/** A half-open range of UTF-16 indexes into the original text. */
export interface TextSpan {
  start: number
  end: number
}

/**
 * `skip` drops the characters it marks before the quote rule sees them, so a
 * dropped character between two spaces still leaves one space. A combining
 * mark that a dropped character kept apart from its base is composed with it,
 * as NFC would have done without the dropped character; the composed
 * character maps to its base.
 */
export function normalizeWithMap(text: string, skip?: (text: string, i: number) => boolean): NormalizedText {
  const chars: string[] = []
  const map: number[] = []
  let inWhitespace = false
  let skipped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (skip?.(text, i)) {
      skipped = true
      continue
    }
    const afterSkip = skipped
    skipped = false
    if (afterSkip && COMBINING.test(ch) && chars.length > 0) {
      const base = chars[chars.length - 1]!
      const composed = (base + ch).normalize('NFC')
      if (composed.length === base.length) {
        chars[chars.length - 1] = composed
        continue
      }
    }
    if (WHITESPACE.test(ch)) {
      if (!inWhitespace) {
        chars.push(' ')
        map.push(i)
      }
      inWhitespace = true
      continue
    }
    inWhitespace = false
    chars.push(CURLY_SINGLE.test(ch) ? "'" : CURLY_DOUBLE.test(ch) ? '"' : ch)
    map.push(i)
  }
  let start = 0
  let end = chars.length
  while (start < end && chars[start] === ' ') start++
  while (end > start && chars[end - 1] === ' ') end--
  return { norm: chars.slice(start, end).join(''), map: map.slice(start, end) }
}

/**
 * The span of `haystack` holding the first match of `needle` under the quote
 * rule, or null. Meaningful only when `haystack` is NFC.
 */
export function findSpan(haystack: string, needle: string): TextSpan | null {
  const target = normalizeQuote(needle)
  if (target === '') return null
  const { norm, map } = normalizeWithMap(haystack)
  const at = norm.indexOf(target)
  if (at < 0) return null
  return wholeChars(haystack, map[at]!, map[at + target.length - 1]! + 1)
}

const HIGH_SURROGATE = /[\uD800-\uDBFF]/
const LOW_SURROGATE = /[\uDC00-\uDFFF]/
const COMBINING = /\p{M}/u

/**
 * Moves a span's ends off the middle of a surrogate pair. A needle with a lone
 * surrogate at either end matches one half of a pair in the haystack, and a
 * cut there would store half a character, which PostgreSQL refuses.
 */
function wholeChars(text: string, start: number, end: number): TextSpan {
  const from = start > 0 && LOW_SURROGATE.test(text[start]!) && HIGH_SURROGATE.test(text[start - 1]!) ? start - 1 : start
  const to = end < text.length && LOW_SURROGATE.test(text[end]!) && HIGH_SURROGATE.test(text[end - 1]!) ? end + 1 : end
  return { start: from, end: to }
}

/** Markdown emphasis characters: bold and italic, code spans, strikethrough. */
const EMPHASIS = /[*_`~]/

/**
 * Whether `text[i]` is a markdown emphasis marker. One with whitespace or the
 * text's edge on both sides can neither open nor close emphasis: it is a list
 * bullet (`* item`) or a literal, and stays.
 */
function isEmphasisAt(text: string, i: number): boolean {
  if (!EMPHASIS.test(text[i]!)) return false
  const before = i === 0 || WHITESPACE.test(text[i - 1]!)
  const after = i === text.length - 1 || WHITESPACE.test(text[i + 1]!)
  return !(before && after)
}

function withoutEmphasis(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) if (!isEmphasisAt(text, i)) out += text[i]
  return out
}

/**
 * The characters to store for `needle` found in `haystack` once markdown
 * emphasis is set aside on both sides, then the quote rule applied; null when
 * it is not there or holds nothing but emphasis. The span is widened over
 * emphasis characters touching either edge, so `**Store:** x` is stored with
 * both markers. The span is cut from the haystack's NFC form, which is the
 * haystack itself for transcript text, so the stored text is always the
 * turn's and never the model's copy.
 */
export function spanIgnoringEmphasis(haystack: string, needle: string): string | null {
  const target = normalizeQuote(withoutEmphasis(needle))
  if (target === '') return null
  const text = haystack.normalize('NFC')
  const { norm, map } = normalizeWithMap(text, isEmphasisAt)
  const at = norm.indexOf(target)
  if (at < 0) return null
  let { start, end } = wholeChars(text, map[at]!, map[at + target.length - 1]! + 1)
  while (start > 0 && isEmphasisAt(text, start - 1)) start--
  while (end < text.length && (isEmphasisAt(text, end) || COMBINING.test(text[end]!))) end++
  return text.slice(start, end)
}

export function isNfc(text: string): boolean {
  return text === text.normalize('NFC')
}

/**
 * The characters to store for a quote already accepted from `haystack`: the
 * original span when the haystack is NFC (transcript text is), else the
 * model's string, which the trigger accepts as well.
 */
export function exactSpan(haystack: string, quote: string): string {
  if (!isNfc(haystack)) return quote
  const span = findSpan(haystack, quote)
  return span === null ? quote : haystack.slice(span.start, span.end)
}
