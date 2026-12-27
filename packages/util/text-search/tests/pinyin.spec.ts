/** Pinyin matching, ranking and index-local dictionary work. */
import { describe, expect, it, vi } from 'vitest'
import { matchPinyin, pinyinSearch, preparePinyin, TextSearchIndex, type SearchKeys } from '../src/index.ts'

function match(text: string, query: string) {
  const key = preparePinyin(text)
  if (key) return matchPinyin(key, query)
  return undefined
}

describe('pinyin matching', () => {
  const title = 'DSH 修改协调者'

  it('keeps ordered spellings local to title discovery and accepts each final syllable prefix', () => {
    const item = '排查 Mac 休眠后 DSH 会话重连异常'
    const index = new TextSearchIndex([item], text => ({ pinyin: [text] }), pinyinSearch)
    const query = 'xiumianyichang'
    expect(index.search(query)).toEqual([])
    for (let n = 8; n <= query.length; n++) {
      expect(index.searchTitles(query.slice(0, n))).toEqual([{ item, skipped: true }])
    }
    for (const term of ['MacXiuMianYiChang', 'dshchonglianyichang', 'chonglian', 'zhonglian', 'xiumian yichang']) {
      expect(index.searchTitles(term), term).toHaveLength(1)
    }
    for (const term of ['xmyc', 'xiumiyichang', 'yichangxiumian', 'xiumianmian', 'xiumacdsh']) {
      expect(index.searchTitles(term), term).toEqual([])
    }
    expect(index.update(['新标题'], text => ({ pinyin: [text] })).searchTitles(query)).toEqual([])
  })

  it('keeps ambiguous syllable boundaries and handles queries longer than 32 letters', () => {
    const item = '先西安' + '会话'.repeat(6) + '问题异常'
    const index = new TextSearchIndex([item], text => ({ pinyin: [text] }), pinyinSearch)
    expect(index.searchTitles('xian' + 'huihua'.repeat(6) + 'yichang')).toHaveLength(1)
    expect(index.searchTitles('xiananhuihua')).toHaveLength(1)
    expect(index.searchTitles('xian' + 'huihua'.repeat(7))).toEqual([])
  })

  it('keeps the contextual reading and accepts a partial last syllable', () => {
    expect(match(title, 'XieTiao')).toEqual({ kind: 'full', prefix: false, complete: true })
    expect(match(title, 'xiet')).toEqual({ kind: 'full', prefix: false, complete: false })
    expect(match(title, 'xiediao')).toBeUndefined()
    expect(match(title, 'ietiao')).toBeUndefined()
    expect(match(title, 'xiezhe')).toBeUndefined()
    expect(match('重庆银行', 'chongqingyinhang')).toEqual({ kind: 'full', prefix: true, complete: true })
    expect(match('重庆银行', 'zhongqing')).toBeUndefined()
  })

  it('matches adjacent initials and prefers full spellings across runs', () => {
    for (const query of ['xt', 'XTZ', 'xgxt']) {
      expect(match(title, query)).toEqual({ kind: 'initials', prefix: false, complete: true })
    }
    expect(match(title, 'xgz')).toBeUndefined()
    expect(match('协调者', 'xt')).toEqual({ kind: 'initials', prefix: true, complete: true })
    expect(match('飞安/发', 'fa')).toEqual({ kind: 'full', prefix: false, complete: true })
  })

  it('measures prefixes from the original start, including leading separators', () => {
    expect(match('协调者.md', 'xiet')).toEqual({ kind: 'full', prefix: true, complete: false })
    expect(match(' 协调者', 'xie')).toEqual({ kind: 'full', prefix: false, complete: true })
    expect(match('DSH协调者', 'xt')).toEqual({ kind: 'initials', prefix: false, complete: true })
    expect(match('协调者', 'tiao')).toEqual({ kind: 'full', prefix: false, complete: true })
  })

  it('requires at least two letters and uses v for ü', () => {
    expect(match('绿色旅行', 'LVSE')).toEqual({ kind: 'full', prefix: true, complete: true })
    expect(match('绿色旅行', 'lvxing')).toEqual({ kind: 'full', prefix: false, complete: true })
    for (const query of ['', 'x', 'X', 'x1', 'xi-', 'xie tiao', 'xie调', ' xi']) {
      expect(match(title, query)).toBeUndefined()
    }
  })

  it('does not cross punctuation, paths, other scripts or unknown Han characters', () => {
    for (const separator of ['/', '\\', ' ', '。', '-', '、', 'abc', '2', '𠀀']) {
      const text = `中${separator}国`
      expect(match(text, 'zhongguo')).toBeUndefined()
      expect(match(text, 'zg')).toBeUndefined()
      expect(match(text, 'guo')).toEqual({ kind: 'full', prefix: false, complete: true })
    }
    expect(preparePinyin('')).toBeUndefined()
    expect(preparePinyin('src/README.md')).toBeUndefined()
    expect(preparePinyin('𠀀')).toBeUndefined()
  })
})

describe('TextSearchIndex pinyin keys', () => {
  const keys = (text: string): SearchKeys => ({ fuzzy: [text], pinyin: [text] })

  it('limits readings to explicitly enabled keys and still requires every term', () => {
    const items = ['DSH 修改协调者', '协调者', 'DSH 修改']
    expect(new TextSearchIndex(items, text => ({ fuzzy: [text] })).search('xtz')).toEqual([])
    expect(new TextSearchIndex(items, text => ({ substring: [text] }), pinyinSearch).search('xtz')).toEqual([])
    expect(() => new TextSearchIndex(items, keys)).toThrow(/pinyinSearch/)
    const index = new TextSearchIndex(items, keys, pinyinSearch)
    expect(index.search('DSH xietiao')).toEqual([items[0]])
    expect(index.search('修改 XT')).toEqual([items[0]])
    expect(index.search('xgxt')).toEqual([items[0]])
    expect(index.search('DSH xiediao')).toEqual([])
    expect(index.search('')).toBe(items)
    expect(index.search('x')).toEqual([])
    expect(index.search('xie')).toEqual([items[1], items[0]])
  })

  it('keeps literal names first, spellings above fuzzy matches and initials last', () => {
    const items = ['项目工程', 'f-a', '飞安', 'DSH 发型', '发型', '发票', 'my-fa', 'fa test']
    const index = new TextSearchIndex(items, text => ({
      fuzzy: [text], pinyin: [undefined, text, ''], substring: [text === '项目工程' ? 'fa' : undefined],
    }), pinyinSearch)
    expect(index.search('fa')).toEqual(['fa test', 'my-fa', '发型', '发票', 'DSH 发型', 'f-a', '项目工程', '飞安'])
  })

  it('retains multi-term weights when no pinyin spelling wins', () => {
    const items = ['cpt', 'c-p-t f-t-r']
    const terms = (text: string): SearchKeys => ({ fuzzy: [text], substring: [text === 'cpt' ? 'ftr' : undefined] })
    expect(new TextSearchIndex(items, terms).search('cpt ftr')).toEqual(['c-p-t f-t-r', 'cpt'])
    const index = new TextSearchIndex(items, text => ({ ...terms(text), pinyin: ['协调者'] }), pinyinSearch)
    expect(index.search('cpt ftr')).toEqual(['c-p-t f-t-r', 'cpt'])
  })

  it('prepares each Han run once on demand and reuses only retained runs on update', () => {
    const prepare = vi.fn(preparePinyin)
    const items = ['DSH 协调1', '协调2', 'plain', '𠀀']
    const index = new TextSearchIndex(items, keys, { prepare })
    for (const query of ['', '协', 'x', 'x1']) index.search(query)
    expect(prepare).not.toHaveBeenCalled()
    expect(index.search('xie')).toEqual(['协调2', 'DSH 协调1'])
    expect(index.search('xt')).toEqual(['DSH 协调1', '协调2'])
    expect(prepare.mock.calls).toEqual([['协调'], ['𠀀']])
    const next = index.update(['协调3', '修改'], keys)
    expect(next.search('xt')).toEqual(['协调3'])
    expect(next.search('xg')).toEqual(['修改'])
    expect(index.search('xg')).toEqual([])
    expect(prepare.mock.calls).toEqual([['协调'], ['𠀀'], ['修改']])
    next.update(['𠀀'], keys).search('xt')
    expect(prepare).toHaveBeenCalledTimes(4)
  })

  it('skips conversion if an existing literal name match already wins', () => {
    const prepare = vi.fn(preparePinyin)
    const index = new TextSearchIndex(['DSH 协调者', 'my-DSH 修改'], keys, { prepare })
    expect(index.search('DSH')).toEqual(['DSH 协调者', 'my-DSH 修改'])
    expect(prepare).not.toHaveBeenCalled()
  })

  it('keeps runs from unchanged titles available for new titles without retaining removed runs', () => {
    const prepare = vi.fn(preparePinyin)
    const index = new TextSearchIndex(['DSH 协调1', '修改'], keys, { prepare })
    expect(index.search('xt')).toEqual(['DSH 协调1'])
    const kept = index.update(['DSH 协调1'], keys)
    const added = kept.update(['DSH 协调1', '协调2', '修改'], keys)
    expect(added.search('xie')).toEqual(['协调2', 'DSH 协调1'])
    expect(prepare.mock.calls).toEqual([['协调'], ['修改'], ['修改']])
  })
})
