/** Syllable-aligned search over consecutive Han characters. */
import { pinyin } from 'pinyin-pro'

/** Consecutive Han characters whose readings depend on one another. */
export const HAN_RUN = /[\p{Unified_Ideograph}〇]+/gu

/** The readings of one string, separated wherever the original text breaks a run. */
export type PinyinSearchKey = readonly {
  readonly prefix: boolean
  readonly full: string
  readonly starts: readonly number[]
  readonly initials: string
}[]

/**
 * Choose one contextual reading per character, keeping unknown characters as separators.
 * @param text - original text, including any leading punctuation or path components.
 * @returns a reusable key, or undefined when no character has a reading.
 */
export function preparePinyin(text: string): PinyinSearchKey | undefined {
  const runs: PinyinSearchKey[number][] = []
  for (const match of text.matchAll(HAN_RUN)) {
    const syllables = pinyin(match[0], { type: 'array', toneType: 'none', v: true })
    const starts: number[] = []
    let full = ''
    let initials = ''
    for (const syllable of syllables) {
      starts.push(full.length)
      // The dictionary returns an unrecognized character unchanged. Neither form may skip it.
      const reading = /^[a-z]+$/.test(syllable) ? syllable : ' '
      full += reading
      initials += reading.charAt(0)
    }
    if (initials.trim()) runs.push({ prefix: match.index === 0, full, starts, initials })
  }
  return runs.length === 0 ? undefined : runs
}

/** Pass this to TextSearchIndex for pinyin keys. Other browser bundles can omit the dictionary. */
export const pinyinSearch = { prepare: preparePinyin } as const

/**
 * Normalize one query term before looking up any keys.
 * @param query - a single unbroken query term.
 * @returns lower-case letters, or undefined for an ineligible term.
 */
export function pinyinTerm(query: string): string | undefined {
  if (!/^[a-zA-Z]{2,}$/.test(query)) return undefined
  return query.toLowerCase()
}

interface PinyinMatch {
  readonly kind: 'full' | 'initials'
  readonly prefix: boolean
  readonly complete: boolean
}

/**
 * Match consecutive syllables or initials. Full spellings take priority and may end mid-syllable.
 * @param key - readings produced by {@link preparePinyin}.
 * @param query - at least two ASCII letters, case-insensitive, with `v` for `ü`.
 * @returns undefined on a miss. `prefix` starts at the beginning of the original text.
 * `complete` ends on a syllable boundary or matches initials.
 */
export function matchPinyin(key: PinyinSearchKey, query: string): PinyinMatch | undefined {
  const term = pinyinTerm(query)
  if (term === undefined) return undefined
  return matchPinyinTerm(key, term)
}

/**
 * Match a term already normalized for an entire list.
 * @param key - readings of one item.
 * @param term - the result of {@link pinyinTerm}.
 * @returns the first full spelling or, failing that, the first initials match.
 */
export function matchPinyinTerm(key: PinyinSearchKey, term: string): PinyinMatch | undefined {
  for (const run of key) {
    for (const start of run.starts) {
      if (!run.full.startsWith(term, start)) continue
      const end = start + term.length
      return { kind: 'full', prefix: run.prefix && start === 0, complete: end === run.full.length || run.starts.includes(end) }
    }
  }
  for (const run of key) {
    const start = run.initials.indexOf(term)
    if (start >= 0) return { kind: 'initials', prefix: run.prefix && start === 0, complete: true }
  }
  return undefined
}
