import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalizeQuote } from '../../src/items/quote.js'
import { exactSpan, findSpan, isNfc, normalizeWithMap, spanIgnoringEmphasis } from '../../src/extraction/normalize.js'

interface QuoteCase {
  why: string
  input: string
  normalized: string
}

const casesPath = fileURLToPath(new URL('../../src/items/quote.cases.json', import.meta.url))
const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as QuoteCase[]

describe('normalizeWithMap', () => {
  it.each(cases.map((c) => [c.why, c] as const))('matches the quote rule on NFC input: %s', (_why, c) => {
    expect(normalizeWithMap(c.input.normalize('NFC')).norm).toBe(c.normalized)
  })

  it('agrees with normalizeQuote for every BMP character between two letters', () => {
    const mismatches: string[] = []
    for (let code = 0; code <= 0xffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue
      const text = `a${String.fromCharCode(code)}b`
      if (normalizeWithMap(text.normalize('NFC')).norm !== normalizeQuote(text)) {
        mismatches.push(code.toString(16))
      }
    }
    expect(mismatches).toEqual([])
  })

  it('maps every emitted character to the original character it came from', () => {
    const text = '  don\u2019t \t ship\u00a0it\u201d  '
    const { norm, map } = normalizeWithMap(text)
    expect(norm).toBe('don\'t ship it"')
    expect(map).toEqual([2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 16, 17])
  })

  it('keeps zero-width characters and case', () => {
    expect(normalizeWithMap('Ship\u200bIt').norm).toBe('Ship\u200bIt')
  })
})

describe('findSpan', () => {
  it('returns the original span of a quote that differs in quotes and spacing', () => {
    const haystack = 'Fine. Don\u2019t  ship it\nuntil Monday.'
    const span = findSpan(haystack, "Don't ship it until")
    expect(span).not.toBeNull()
    expect(haystack.slice(span!.start, span!.end)).toBe('Don\u2019t  ship it\nuntil')
  })

  it('returns the first match', () => {
    expect(findSpan('go, go now', 'go')).toEqual({ start: 0, end: 2 })
    expect(findSpan('go \u{1F680} now', 'go \uD83D')).toEqual({ start: 0, end: 5 })
    expect(findSpan('\u{1F680} go', '\uDE80 go')).toEqual({ start: 0, end: 5 })
  })

  it('returns null for a quote that is absent or empty', () => {
    expect(findSpan('keep Postgres', 'keep SQLite')).toBeNull()
    expect(findSpan('keep Postgres', ' \n ')).toBeNull()
  })

  it('keeps a character outside the BMP whole at the end of a span', () => {
    const haystack = 'ship it \u{1F680} now'
    const span = findSpan(haystack, 'it \u{1F680}')
    expect(haystack.slice(span!.start, span!.end)).toBe('it \u{1F680}')
  })
})

describe('spanIgnoringEmphasis', () => {
  it('finds text copied without its bold markers and returns the original characters, markers included', () => {
    const haystack = 'Two choices:\n1. **Table names:** snake_case `order_lines`, or PascalCase?\n2. **Pushes:** none?'
    expect(spanIgnoringEmphasis(haystack, 'Table names: snake_case `order_lines`, or PascalCase?')).toBe(
      '**Table names:** snake_case `order_lines`, or PascalCase?',
    )
  })

  it('sets aside asterisks, underscores, backticks and tildes on both sides', () => {
    expect(spanIgnoringEmphasis('Use ~~old~~ `new_name` here?', 'Use old newname here?')).toBe('Use ~~old~~ `new_name` here?')
    expect(spanIgnoringEmphasis('Use the new name here?', 'Use the **new** name here?')).toBe('Use the new name here?')
  })

  it('widens over markers at either edge without crossing whitespace', () => {
    expect(spanIgnoringEmphasis('a **bold** claim', 'bold')).toBe('**bold**')
    expect(spanIgnoringEmphasis('keep `x_y` and ** z', 'x_y')).toBe('`x_y`')
  })

  it('keeps a character outside the BMP whole at either edge of the span', () => {
    const span = spanIgnoringEmphasis('see **\u{1F600} Store:** x \u{1F680}?', '\u{1F600} Store: x \u{1F680}')
    expect(span).toBe('**\u{1F600} Store:** x \u{1F680}')
    expect(span!.isWellFormed()).toBe(true)
  })

  it('keeps a marker with whitespace or the text edge on both sides, as a list bullet or a literal', () => {
    const haystack = 'Choose?\n* **Postgres**\n* SQLite'
    expect(spanIgnoringEmphasis(haystack, 'Choose? Postgres SQLite')).toBeNull()
    expect(spanIgnoringEmphasis(haystack, 'Choose? * Postgres * SQLite')).toBe(haystack)
    expect(spanIgnoringEmphasis('a * b and **c**', 'a b and c')).toBeNull()
  })

  it('composes a combining mark that a dropped marker separated from its base, as the quote rule does', () => {
    expect(spanIgnoringEmphasis('**cafe**\u0301 menu?', 'caf\u00e9 menu?')).toBe('**cafe**\u0301 menu?')
    expect(spanIgnoringEmphasis('**cafe**\u0301 menu?', 'caf\u00e9')).toBe('**cafe**\u0301')
  })

  it('never ends or starts a span inside a surrogate pair, even for a needle with a lone surrogate', () => {
    const ended = spanIgnoringEmphasis('**go** \u{1F680} now', 'go \uD83D')
    expect(ended).toBe('**go** \u{1F680}')
    expect(ended!.isWellFormed()).toBe(true)
    const started = spanIgnoringEmphasis('\u{1F680} **go**', '\uDE80 go')
    expect(started).toBe('\u{1F680} **go**')
    expect(started!.isWellFormed()).toBe(true)
  })

  it('applies the quote rule to quotes and spacing as well', () => {
    expect(spanIgnoringEmphasis('**Don\u2019t**  ship  it?', "Don't ship it?")).toBe('**Don\u2019t**  ship  it?')
  })

  it('returns null for absent text and for a needle made only of markers', () => {
    expect(spanIgnoringEmphasis('**keep** Postgres', 'keep SQLite')).toBeNull()
    expect(spanIgnoringEmphasis('**keep** Postgres', '** `` __ ~')).toBeNull()
  })

  it("cuts the span from the turn's NFC form when the turn is not NFC, never returning the model's copy", () => {
    const haystack = '**cafe\u0301** menu?'
    expect(isNfc(haystack)).toBe(false)
    expect(spanIgnoringEmphasis(haystack, 'caf\u00e9 menu')).toBe('**caf\u00e9** menu')
  })
})

describe('exactSpan', () => {
  it("stores the speaker's characters when the text is NFC", () => {
    expect(exactSpan('don\u2019t  ship it', "don't ship it")).toBe('don\u2019t  ship it')
  })

  it("stores the model's string when the text is not NFC", () => {
    const haystack = 'cafe\u0301 is open'
    expect(isNfc(haystack)).toBe(false)
    expect(exactSpan(haystack, 'caf\u00e9 is')).toBe('caf\u00e9 is')
  })
})
