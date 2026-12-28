import { expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Bookmark } from '../src/bookmark-types.ts'
import { adjacent, changeSet, idOf, ReadingHistory, type Visit } from '../src/client/bookmarks/history.ts'

function visit(seq: number, session = 'main', offset = 0): Visit {
  return { position: { sessionId: session as SessionId, variant: 'main', seq, key: `row-${seq}`, offset,
    fingerprint: '0123456789abcdef' }, ratio: 0.25 }
}
function mark(letter: string, target: Visit): Bookmark { return { letter, position: target.position, updatedAt: 1 } }

it('isolates lowercase letters in side and child sessions, even for copied history', () => {
  const scopes = ['main', 'side', 'child'].map(id => visit(2, id))
  expect(new Set(scopes.map(v => idOf(mark('a', v)))).size).toBe(3)
  expect(new Set(scopes.map(v => idOf(mark('A', v)))).size).toBe(1)
})

it('deduplicates letters at a position and visits the current document in both directions', () => {
  const from = visit(4)
  const marks = [mark('a', visit(4, 'main', 12)), mark('Z', visit(2)), mark('b', visit(6)),
    mark('C', visit(6)), mark('D', visit(5, 'other')), mark('f', from)]
  expect(adjacent(marks, from.position, 1)).toEqual([visit(4, 'main', 12).position, visit(6).position])
  expect(adjacent(marks, from.position, -1)).toEqual([visit(2).position])
})

it('checks both slots in one transaction when promoting a local letter onto an occupied global letter', () => {
  const local = mark('a', visit(3))
  const global = mark('A', visit(7, 'other'))
  const promoted = { ...local, letter: 'A' }
  expect(changeSet([local, global], local, promoted)).toEqual([
    { before: local, after: null }, { before: global, after: promoted },
  ])
})

it('keeps the departure point independent of subsequent changes to letters', () => {
  const history = new ReadingHistory()
  const a = visit(1)
  const b = visit(2, 'side')
  history.record(a, b)
  expect(history.previous).toBe(a)
  history.record(b, a)
  expect(history.previous).toBe(b)
  history.record(a, a)
  expect(history.previous).toBe(b)
  expect(history.back).toEqual([a, b])
})

it('consumes skipped entries on success and discards forward history on a new jump', () => {
  const history = new ReadingHistory()
  const a = visit(1)
  const b = visit(2)
  const c = visit(3)
  history.record(a, b)
  history.record(b, c)
  history.record(c, a, history.back)
  expect(history.forward).toEqual([c])
  expect(history.back).toEqual([])
  history.record(a, b)
  expect(history.forward).toEqual([])
  for (let i = 0; i < 150; i++) history.record(visit(i), visit(i + 1))
  expect(history.back).toHaveLength(100)
  expect(history.back[0]?.position.seq).toBe(50)
  expect(new ReadingHistory().back).toEqual([])
})
