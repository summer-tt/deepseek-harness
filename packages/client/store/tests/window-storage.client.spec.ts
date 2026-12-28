import { afterEach, expect, it, vi } from 'vitest'
import { windowViewStorage } from '../src/client/index.ts'

function memory(): Storage {
  const entries = new Map<string, string>()
  return {
    get length() { return entries.size },
    key: i => [...entries.keys()][i] ?? null,
    clear: () => { entries.clear() },
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value) },
    removeItem: (key) => { entries.delete(key) },
  }
}
function open(id: string, layout = true, reading = true, migrate = false) {
  const onDiscard = vi.fn<(listener: (ids: string[]) => void) => () => void>(() => () => {})
  vi.stubGlobal('sessionStorage', memory())
  vi.stubGlobal('dshDesktop', { isSecondaryWindow: id !== 'a', windowRestore: { id, layout, reading, migrate, onDiscard } })
  const storage = windowViewStorage()!
  expect(windowViewStorage()).toBe(storage)
  expect(onDiscard).toHaveBeenCalledOnce()
  return { storage, discard: onDiscard.mock.calls[0]![0] }
}
afterEach(() => vi.unstubAllGlobals())

it('restores the same Session in two windows regardless of opening order and limits tab inventory to the current window', () => {
  const local = memory()
  vi.stubGlobal('localStorage', local)
  const key = 'dsh.sidebar-right.v1.same-session'
  local.setItem(key, 'original')
  const a = open('a', true, true, true).storage
  expect(a.getItem(key)).toBe('original')
  a.setItem(key, 'fullscreen')
  const b = open('b').storage
  expect(b.getItem(key)).toBeNull()
  b.setItem(key, 'hidden')
  b.setItem('dsh.conversation.same-session', 'draft')
  expect(b.length).toBe(1)
  expect(b.key(0)).toBe(key)
  const reloaded = open('b')
  expect(reloaded.storage.getItem(key)).toBe('hidden')
  expect(reloaded.storage.getItem('dsh.conversation.same-session')).toBeNull()
  expect(open('a').storage.getItem(key)).toBe('fullscreen')
  reloaded.discard(['b'])
  expect(b.getItem(key)).toBeNull()
  expect(a.getItem(key)).toBe('fullscreen')
  expect(local.getItem(key)).toBe('original')
})

it('allows layout and reading to be disabled independently of navigation', () => {
  vi.stubGlobal('localStorage', memory())
  const first = open('c', false, true).storage
  first.setItem('dsh.sessions.current', 'remote')
  first.setItem('dsh.layout.tab.1', 'ledger')
  first.setItem('dsh.reading.chat.v1.main.session', 'previous')
  const second = open('c').storage
  expect(second.getItem('dsh.layout.tab.1')).toBeNull()
  expect(second.getItem('dsh.reading.chat.v1.main.session')).toBe('previous')
  const third = open('c', true, false).storage
  expect(third.getItem('dsh.reading.chat.v1.main.session')).toBeNull()
  expect(third.getItem('dsh.sessions.current')).toBe('remote')
})
