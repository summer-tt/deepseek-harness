// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  capturePosition, getPositionPreview, movePosition, resolveCharacter, restorePosition, settlePosition, viewport,
} from '../src/client/bookmarks/position.ts'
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

it('skips screen reader announcements beside turn process buttons even when their ranges have height', () => {
  const { root, row } = fixture()
  const announcement = document.createElement('span')
  announcement.setAttribute('role', 'status')
  announcement.setAttribute('aria-live', 'polite')
  announcement.textContent = 'Turn finished'
  const control = document.createElement('button')
  control.dataset.turnProcess = '3'
  control.textContent = 'Completed in 1s'
  row.replaceChildren(announcement, control)
  expect(capturePosition(root, root, source)).toBeUndefined()
})

it('centers above the composer, restores relative height, and supports legacy quarter-height positions', () => {
  const { root, row, p } = fixture()
  const composer = document.createElement('div')
  composer.dataset.composerSeat = ''
  composer.getBoundingClientRect = () => box(300, 100)
  root.append(composer)
  const code = document.createElement('pre')
  code.textContent = 'ab\ncd\nef\nghi'
  p.replaceWith(code)
  expect(viewport(root)).toEqual({ top: 0, bottom: 300, line: 150 })
  const position = capturePosition(root, root, source)
  if (!position) throw new Error('code missing')
  expect(position.offset).toBe(7)
  expect(position.ratio).toBe(0.5)
  const token = document.createElement('span')
  token.textContent = 'cd\nef\nghi'
  code.replaceChildren('ab\n', token)
  expect(resolveCharacter(row, position)?.range.toString()).toBe('f')
  Range.prototype.getBoundingClientRect = () => box(300)
  expect(restorePosition(row, root, position)).toBe(true)
  expect(root.scrollTop).toBe(150)
  root.scrollTop = 0
  const { ratio: _ratio, ...legacy } = position
  expect(restorePosition(row, root, legacy)).toBe(true)
  expect(root.scrollTop).toBe(225)
})

it('honors a selection before paging but ignores it when explicitly recentering', () => {
  const { root, row, p } = fixture()
  const text = document.createTextNode('center')
  const block = document.createElement('h3')
  block.append(text)
  row.append(block)
  Range.prototype.getBoundingClientRect = function () {
    return box(this.startContainer === text ? 190 : 80)
  }
  const selected = document.getSelection()
  selected?.setBaseAndExtent(p.firstChild!, 2, p.firstChild!, 4)
  expect(capturePosition(root, root, source)).toMatchObject({ offset: 2, ratio: 0.2 })
  const cursor = capturePosition(root, root, source, undefined, true)
  expect(cursor).toMatchObject({ offset: 6, ratio: 190 / 400 })
  expect(selected?.toString()).toBe('cd')
  expect(root.scrollTop).toBe(0)
  if (!cursor) throw new Error('No recentered position')
  root.getBoundingClientRect = () => box(30, 200)
  expect(restorePosition(row, root, cursor)).toBe(true)
  expect(root.scrollTop).toBe(65)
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
  Range.prototype.getBoundingClientRect = () => box(100)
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

it('moves by block, visual line, heading and visible edge without marking controls', () => {
  const { root, row } = fixture()
  row.innerHTML = '<h2>First</h2><p>one <strong>two three</strong></p><button>copy</button><p>last</p><h2>Next</h2>'
  const top = new Map([['First', 10], ['one ', 160], ['two three', 160], ['last', 300], ['Next', 415]])
  Range.prototype.getBoundingClientRect = function () {
    const start = (top.get(this.startContainer.textContent ?? '') ?? 0) - root.scrollTop
    if (this.startContainer.textContent !== 'two three') return box(start)
    if (this.startOffset >= 4) return box(start + 30)
    return box(start, this.endOffset > 4 ? 50 : 20)
  }
  const current = capturePosition(root, root, source)
  if (!current) throw new Error('No visible position')
  expect(current).toMatchObject({ offset: 13, ratio: 190 / 400 })
  const move = (direction: Parameters<typeof movePosition>[3]) => movePosition(root, root, current, direction)
  for (const direction of ['home', 'up', 'headingUp'] as const) expect(move(direction)?.offset).toBe(0)
  for (const direction of ['down', 'lineDown', 'end'] as const) expect(move(direction)?.offset).toBe(18)
  const previous = move('lineUp')
  if (!previous) throw new Error('Missing previous line')
  expect(previous.offset).toBe(5)
  expect(movePosition(root, root, previous, 'lineDown')?.offset).toBe(13)
  expect(root.scrollTop).toBe(0)
  const next = move('headingDown')
  if (!next) throw new Error('Missing next heading')
  expect(next).toMatchObject({ offset: 22, ratio: 380 / 400 })
  expect(root.scrollTop).toBe(35)
  expect(movePosition(root, root, next, 'down')).toBeUndefined()
  expect(movePosition(root, root, next, 'headingDown')).toBeUndefined()
})

it('crosses mounted rows, skips invalid anchors and scrolls inner output only as far as needed', () => {
  const { root, row, p } = fixture()
  p.style.overflowY = 'auto'
  p.getBoundingClientRect = () => box(150, 60)
  Object.defineProperties(p, { clientHeight: { value: 60 }, scrollHeight: { value: 120 } })
  const other = document.createElement('div')
  other.dataset.chatNodeKey = 'other'
  other.innerHTML = '<p>Other</p>'
  root.append(other.cloneNode(true), other)
  other.dataset.chatReadingSeq = '27'
  Range.prototype.getBoundingClientRect = function () {
    if (!row.contains(this.startContainer)) return box(340)
    return box(150 + this.startOffset * 20 - p.scrollTop, (this.endOffset - this.startOffset) * 20)
  }
  const current = capturePosition(root, root, source)
  if (!current) throw new Error('No visible position')
  expect(current.offset).toBe(2)
  expect(movePosition(root, root, current, 'lineDown')).toMatchObject({ offset: 3, ratio: 190 / 400 })
  expect(p.scrollTop).toBe(20)
  expect(root.scrollTop).toBe(0)
  expect(movePosition(root, root, current, 'down')).toMatchObject({ key: 'other', seq: 27, offset: 0 })
  row.dataset.chatReadingSeq = '30'
  expect(movePosition(root, root, current, 'down')).toBeUndefined()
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
