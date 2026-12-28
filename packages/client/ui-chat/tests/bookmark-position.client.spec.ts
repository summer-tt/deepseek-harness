// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  capturePosition, getPositionPreview, movePosition, resolveCharacter, restorePosition, settlePosition, viewport,
} from '../src/client/bookmarks/position.ts'
import { readExcerpt } from '../src/client/bookmarks/excerpt.ts'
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

it('renders only existing letter markers and never an add-plus button on hover', () => {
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
  expect(root.querySelector('[data-bookmark-letter=""]')).toBeNull()
  expect(root.querySelector('[aria-label="Add"]')).toBeNull()
  const button = root.querySelector<HTMLButtonElement>('[data-bookmark-letter="D"]')
  button?.click()
  expect(open).toHaveBeenCalledWith('D', button)
  expect(open).not.toHaveBeenCalledWith('', expect.anything(), expect.anything())
  expect(getPositionPreview(root, position)).toBe('abcdefsecond')
  markers.update([])
  vi.advanceTimersToNextFrame()
  expect(root.contains(button)).toBe(false)
  markers.dispose()
  expect(root.querySelector('button')).toBeNull()
})

function excerptRow(key: string, seq: number, html: string): HTMLElement {
  const row = document.createElement('div')
  Object.assign(row.dataset, { chatNodeKey: key, chatReadingSeq: String(seq), chatAnchorSeq: String(seq) })
  row.innerHTML = html
  return row
}

it('reads up to 200 code points from the anchor across blocks and mounted rows without UI text, hidden text, or foreign sessions', () => {
  document.body.innerHTML = ''
  const host = document.createElement('div')
  host.dataset.conversationContent = ''
  host.dataset.conversationVariant = 'main'
  host.dataset.conversationSession = 'test'
  host.getBoundingClientRect = () => box(0, 1000)
  document.body.append(host)
  const first = excerptRow('a1', 10, '<p>ignored-head</p><p><span id="anchor-span">alpha beta</span></p><p>gamma</p>' +
    '<button>COPY_BUTTON</button><span data-secret="1">SECRET_TOKEN</span><span hidden>HIDDEN_TEXT</span>' +
    '<details><summary>Summary</summary><span>SECRET_DETAILS</span></details>')
  const second = excerptRow('a2', 11, '<p>delta epsilon</p>')
  host.append(first, second)
  const span = first.querySelector<HTMLElement>('#anchor-span')!
  const pos = capturePosition(host, host, source, span)
  if (!pos) throw new Error('no position')
  expect(pos.offset).toBe(12)
  const excerpt = readExcerpt(host, pos)!
  expect(excerpt.startsWith('alpha beta\ngamma')).toBe(true)
  expect(excerpt).not.toContain('ignored-head')
  expect(excerpt).not.toContain('COPY_BUTTON')
  expect(excerpt).not.toContain('SECRET_TOKEN')
  expect(excerpt).not.toContain('HIDDEN_TEXT')
  expect(excerpt).not.toContain('SECRET_DETAILS')
  expect(excerpt).not.toContain('Summary')
  expect(excerpt).toContain('delta epsilon')

  // A zero-height virtual spacer (present when no rows are omitted, or inside an expanded group with 0 omitted rows)
  // does NOT represent a gap and must not stop the excerpt.
  const zeroSpacer = document.createElement('div')
  zeroSpacer.dataset.chatVirtualSpacer = 'after'
  zeroSpacer.style.height = '0px'
  host.insertBefore(zeroSpacer, second)
  expect(readExcerpt(host, pos)!).toContain('delta epsilon')
  zeroSpacer.remove()

  // A real virtual-scroll spacer with non-zero reserved height between two mounted rows stops the excerpt.
  const spacer = document.createElement('div')
  spacer.dataset.chatVirtualSpacer = 'before'
  spacer.style.height = '120px'
  host.insertBefore(spacer, second)
  const bounded = readExcerpt(host, pos)!
  expect(bounded).not.toContain('delta epsilon')
  spacer.remove()

  // Nested data-chat-flow inside ChatGroupSeat (or even another row with data-chat-node-key) of the SAME Session:
  // process-group member rows are ordinary continuation text when visible, and only stop at the anchor row's own flow.
  const group = document.createElement('div')
  group.dataset.chatGroupKey = 'group-1'
  group.dataset.chatFlow = ''
  const member = excerptRow('member-1', 13, '<p>group-member-body</p>')
  group.append(member)
  second.after(group)
  expect(readExcerpt(host, pos)!).toContain('group-member-body')
  group.remove()

  // A nested flow belonging to another Session (data-chat-history-session != position.sessionId) is never included.
  const foreignFlow = document.createElement('div')
  foreignFlow.dataset.chatFlow = ''
  foreignFlow.dataset.chatHistorySession = 'other-session'
  const foreignFlowRow = excerptRow('f1', 14, '<p>OTHER_SESSION_TEXT</p>')
  foreignFlow.append(foreignFlowRow)
  second.after(foreignFlow)
  expect(readExcerpt(host, pos)!).not.toContain('OTHER_SESSION_TEXT')
  foreignFlow.remove()

  // Another ConversationContent (for example an embedded side chat) is never part of this Session's excerpt.
  const side = document.createElement('div')
  side.dataset.conversationContent = ''
  side.dataset.conversationVariant = 'embedded'
  side.dataset.conversationSession = 'side-session'
  const sideRow = excerptRow('side', 12, '<p>SIDE_CHAT_SECRET</p>')
  side.append(sideRow)
  second.after(side)
  expect(readExcerpt(host, pos)!).not.toContain('SIDE_CHAT_SECRET')
  side.remove()

  // Unresolvable fingerprint returns undefined rather than guessing text.
  expect(readExcerpt(host, { ...pos, offset: pos.offset + 1 })).toBeUndefined()
})

it('counts Unicode code points for the 200-character boundary including emoji', () => {
  document.body.innerHTML = ''
  const host = document.createElement('div')
  host.getBoundingClientRect = () => box(0, 1000)
  document.body.append(host)
  const tail = Array.from({ length: 198 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')
  const row = excerptRow('emoji', 20, `<p>😀😀<span id="start">🚀${tail}最后</span></p>`)
  host.append(row)
  const span = row.querySelector<HTMLElement>('#start')!
  const pos = capturePosition(host, host, source, span)
  if (!pos) throw new Error('no position')
  expect(pos.offset).toBe(4)
  const excerpt = Array.from(readExcerpt(host, pos)!)
  // 1 emoji (🚀) + 198 CJK + 1st boundary char ('最') = 200 code points; '后' (201st) must be excluded.
  expect(excerpt[0]).toBe('🚀')
  expect(excerpt).toHaveLength(200)
  expect(excerpt.at(-1)).toBe('最')
  expect(excerpt.join('')).not.toContain('后')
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

it('excludes action-bar [data-clock] timestamps from excerpts while keeping original offsets, fingerprints and body times', () => {
  document.body.innerHTML = ''
  const host = document.createElement('div')
  host.getBoundingClientRect = () => box(0, 1000)
  document.body.append(host)
  // Action bar before body (header time), body with its own legitimate time 03:58, inline clock label after first <p>,
  // then a second row with a leading clock label before body text.
  const row1 = excerptRow('clock-r1', 30,
    '<div data-clock="end"><span>03:57</span></div>' +
    '<p><span id="body-start">请在 03:58 开会讨论方案</span><span data-clock="end">03:58</span></p>' +
    '<p>第二段继续说明</p>')
  const row2 = excerptRow('clock-r2', 31,
    '<div data-clock="end">04:01</div><p>第三行结论</p>')
  host.append(row1, row2)
  const span = row1.querySelector<HTMLElement>('#body-start')!
  const pos = capturePosition(host, host, source, span)
  if (!pos) throw new Error('no position')
  // Offset must still count the preceding action-bar clock text ('03:57' = 5 UTF-16 units): we do not touch textOf.
  expect(pos.offset).toBe(5)
  // The anchor itself (and subsequent rows) still resolve via original fingerprints/offset unchanged.
  const resolved = resolveCharacter(row1, pos)
  expect(resolved?.range.toString()).toBe('请')

  const excerpt = readExcerpt(host, pos)!
  // Action-bar labels '03:57' (before), '03:58' (action bar after first <p>), '04:01' (before second row) all excluded.
  expect(excerpt.startsWith('请在 03:58 开会讨论方案\n第二段继续说明\n第三行结论')).toBe(true)
  expect(excerpt).not.toContain('03:57')
  expect(excerpt).not.toContain('04:01')
  // Body's own legitimate '03:58' appears exactly once (not the action-bar copy).
  expect(excerpt.match(/03:58/gu)).toHaveLength(1)
  expect(excerpt).toBe('请在 03:58 开会讨论方案\n第二段继续说明\n第三行结论')

  // Legacy coordinate captured before clock exclusion still verifies fingerprint & offset and yields clock-free excerpt:
  const legacy = { ...pos, ratio: 0.25 }
  expect(resolveCharacter(row1, legacy)?.range.toString()).toBe('请')
  expect(restorePosition(row1, host, legacy)).toBe(true)
  expect(readExcerpt(host, legacy)).toBe('请在 03:58 开会讨论方案\n第二段继续说明\n第三行结论')
})

it('keeps the 200 code point budget exact when [data-clock] nodes sit between text nodes', () => {
  document.body.innerHTML = ''
  const host = document.createElement('div')
  host.getBoundingClientRect = () => box(0, 1000)
  document.body.append(host)
  const tail = Array.from({ length: 198 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')
  const row = excerptRow('clock-budget', 40,
    `<div data-clock="end">11:11</div><p><span id="b">😀</span><span data-clock="end">22:22</span>${tail}最后</p>`)
  host.append(row)
  const span = row.querySelector<HTMLElement>('#b')!
  const pos = capturePosition(host, host, source, span)
  if (!pos) throw new Error('no position')
  const points = Array.from(readExcerpt(host, pos)!)
  expect(points[0]).toBe('😀')
  expect(points).toHaveLength(200)
  expect(points.at(-1)).toBe('最')
  expect(points.join('')).not.toContain('22:22')
  expect(points.join('')).not.toContain('11:11')
})
