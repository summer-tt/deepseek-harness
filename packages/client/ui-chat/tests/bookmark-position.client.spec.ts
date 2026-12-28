// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { capturePosition, getPositionPreview, resolveCharacter, restorePosition, settlePosition } from '../src/client/bookmarks/position.ts'
import { mountMarkers } from '../src/client/bookmarks/markers.ts'

const source = { sessionId: 'test' as SessionId, variant: 'main' as const }
const original = Object.getOwnPropertyDescriptors(Range.prototype)

function box(y: number, height = 20) {
  return new DOMRect(50, y, 400, height)
}

function fixture() {
  const root = document.createElement('div')
  const row = document.createElement('div')
  Object.assign(row.dataset, { chatNodeKey: 'assistant/2', chatGroupPart: 'response', chatReadingSeq: '23',
    chatAnchorSeq: '20', chatTurnStartSeq: '15' })
  row.getBoundingClientRect = () => box(0, 400)
  root.getBoundingClientRect = () => box(0, 400)
  root.append(row)
  document.body.append(root)
  const p = document.createElement('p')
  p.textContent = 'abcdef'
  p.getBoundingClientRect = () => box(10)
  row.append(p)
  return { root, row, p }
}

beforeEach(() => {
  Range.prototype.getClientRects = () => Object.assign([box(10)], { item: (i: number) => i === 0 ? box(10) : null })
  Range.prototype.getBoundingClientRect = function (this: Range) {
    return box(10 + this.startOffset * 20, (this.endOffset - this.startOffset) * 20)
  }
})

afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
  Reflect.deleteProperty(Range.prototype, 'getClientRects')
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  Object.defineProperties(Range.prototype, original)
})

it('uses the normalized selection start across inline spans and honors a clicked paragraph first', () => {
  const { root, row, p } = fixture()
  const bold = document.createElement('strong')
  const text = document.createTextNode('selected')
  bold.append(text)
  row.append(bold)
  document.getSelection()?.setBaseAndExtent(text, 5, text, 1)
  const selected = capturePosition(root, root, source)
  expect(selected).toMatchObject({ ...source, offset: 7, key: 'assistant/2', part: 'response', seq: 23, turnSeq: 15 })
  expect(capturePosition(root, root, source, p)?.offset).toBe(0)
  if (!selected) throw new Error('selection missing')
  row.textContent = 'abcdefselected'
  expect(resolveCharacter(row, selected)?.range.toString()).toBe('e')
  row.dataset.chatReadingSeq = '24'
  expect(getPositionPreview(root, selected)).toBeUndefined()
  expect(restorePosition(row, root, selected)).toBe(false)
})

it('places the reading line above the composer and resolves the character after code highlighting', () => {
  const { root, row, p } = fixture()
  const composer = document.createElement('div')
  composer.dataset.composerSeat = ''
  composer.getBoundingClientRect = () => box(300, 100)
  root.append(composer)
  const code = document.createElement('pre')
  code.textContent = 'ab\ncd\nef'
  p.replaceWith(code)
  const position = capturePosition(root, root, source)
  if (!position) throw new Error('code missing')
  expect(position.offset).toBe(3)
  const token = document.createElement('span')
  token.textContent = 'cd\nef'
  code.replaceChildren('ab\n', token)
  expect(resolveCharacter(row, position)?.range.toString()).toBe('c')
  Range.prototype.getBoundingClientRect = () => box(300)
  expect(restorePosition(row, root, position)).toBe(true)
  expect(root.scrollTop).toBe(225)
})

it('aligns a nested output before moving the outer scrollport and excludes secrets and banners', () => {
  const { root, row, p } = fixture()
  row.dataset.chatDisclosures = '["result","subcall"]'
  const secret = document.createElement('span')
  secret.dataset.secret = ''
  secret.textContent = 'sensitive'
  const banner = document.createElement('div')
  banner.dataset.terminalBanner = ''
  banner.textContent = 'running'
  const button = document.createElement('button')
  button.textContent = 'copy'
  row.prepend(secret, banner, button)
  p.dataset.terminalOutput = ''
  p.style.overflowY = 'auto'
  p.getBoundingClientRect = () => box(150, 80)
  Object.defineProperties(p, { clientHeight: { value: 80 }, scrollHeight: { value: 400 } })
  const position = capturePosition(root, root, source, p)
  if (!position) throw new Error('output missing')
  expect(position.disclosures).toEqual(['result', 'subcall'])
  expect(getPositionPreview(root, position)).toBe('abcdef')
  Range.prototype.getBoundingClientRect = () => box(240 - p.scrollTop)
  expect(restorePosition(row, root, position)).toBe(true)
  expect(p.scrollTop).toBe(70)
  expect(root.scrollTop).toBe(70)
  row.hidden = true
  expect(getPositionPreview(root, position)).toBeUndefined()
})

it('promotes a live offset only on matching text and anchor, including after an append', () => {
  const { root, row, p } = fixture()
  delete row.dataset.chatReadingSeq
  const live = capturePosition(root, root, source, p)
  if (!live) throw new Error('live mark missing')
  expect(live).toMatchObject({ pending: true, seq: 20 })
  expect(live.fingerprint).toMatch(/^[a-f0-9]{16}$/)
  expect(settlePosition(root, live)).toBeUndefined()
  p.append(' more')
  row.dataset.chatReadingSeq = '25'
  const settled = settlePosition(root, live)
  expect(settled).toMatchObject({ seq: 25, offset: 0 })
  expect(settled).not.toHaveProperty('pending')
  row.dataset.chatAnchorSeq = '30'
  expect(settlePosition(root, live)).toBe('invalid')
  row.dataset.chatAnchorSeq = '20'
  p.textContent = 'other abcdef'
  expect(settlePosition(root, live)).toBe('invalid')
})

it('provides letter and explicit paragraph actions without including their labels in the text', () => {
  vi.useFakeTimers()
  const { root, p, row } = fixture()
  const next = document.createElement('p')
  next.textContent = 'second'
  next.getBoundingClientRect = () => box(140)
  row.append(next)
  const position = capturePosition(root, root, source, p)
  if (!position) throw new Error('paragraph missing')
  const open = vi.fn()
  const markers = mountMarkers(root, root, open, 'Add')
  markers.update([{ letter: 'a', position }, { letter: 'D', position }])
  next.dispatchEvent(new Event('pointerover', { bubbles: true }))
  vi.advanceTimersToNextFrame()
  const button = root.querySelector<HTMLButtonElement>('[data-bookmark-letter="D"]')
  button?.click()
  expect(open).toHaveBeenCalledWith('D', button)
  const add = root.querySelector<HTMLButtonElement>('[aria-label="Add"]')
  add?.click()
  expect(open).toHaveBeenCalledWith('', add, next)
  expect(getPositionPreview(root, position)).toBe('abcdefsecond')
  markers.update([])
  vi.advanceTimersToNextFrame()
  expect(root.contains(button)).toBe(false)
  markers.dispose()
  expect(root.querySelector('button')).toBeNull()
})

it('ignores the hidden live list and clipped rows when browsing detached history', () => {
  const { root, row } = fixture()
  const hidden = document.createElement('div')
  hidden.hidden = true
  const clipped = document.createElement('div')
  clipped.dataset.stepProcessBody = ''
  clipped.getBoundingClientRect = () => box(220, 40)
  for (const parent of [hidden, clipped]) {
    const copy = row.cloneNode(true) as HTMLElement
    copy.dataset.chatReadingSeq = '42'
    copy.getBoundingClientRect = () => box(100, 100)
    parent.append(copy)
    root.prepend(parent)
  }
  expect(capturePosition(root, root, source)?.seq).toBe(23)
  expect(capturePosition(root, root, source, hidden)).toBeUndefined()
})

it('invalidates cached ranges when a seat is reused, and cancels scheduled updates on teardown', async () => {
  vi.useFakeTimers()
  const { root, row, p } = fixture()
  const position = capturePosition(root, root, source, p)
  if (!position) throw new Error('paragraph missing')
  const markers = mountMarkers(root, root, vi.fn())
  markers.update([{ letter: 'a', position }])
  vi.advanceTimersToNextFrame()
  expect(root.querySelector('button')?.textContent).toBe('a')
  row.dataset.chatReadingSeq = '99'
  await Promise.resolve()
  vi.advanceTimersToNextFrame()
  expect(root.querySelector('button')).toBeNull()
  row.dataset.chatReadingSeq = '23'
  markers.update([{ letter: 'a', position }])
  markers.dispose()
  vi.advanceTimersToNextFrame()
  expect(root.querySelector('[data-bookmark-layer]')).toBeNull()
})
