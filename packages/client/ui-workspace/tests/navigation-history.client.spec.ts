// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NavigationHistory, type DraftVisit } from '../src/client/navigation-history.ts'

const sid = (id: string): SessionId => brandString<SessionId>(id)
const a: DraftVisit = { host: { providerId: 'core', hostId: 'local' }, workspaceId: brandString<WorkspaceId>('app'), id: sid('a') }
const b: DraftVisit = { ...a, host: { providerId: 'remote', hostId: 'peer' }, scope: 'owner', preset: 'standard', id: sid('b') }

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

describe('navigation history', () => {
  it('keeps conversations in last visit order across reloads in one window', () => {
    const first = new NavigationHistory()
    first.visit(a.id)
    first.visit(b.id)
    first.visit(a.id)
    const reload = new NavigationHistory()
    expect(reload.previous()).toEqual([a.id, b.id])
    reload.forget(a.id)
    expect(reload.previous()).toEqual([b.id])
    sessionStorage.clear()
    expect(new NavigationHistory().previous()).toEqual([])
  })

  it('prefers visits in this window while sharing drafts and the explicit target across windows', () => {
    const first = new NavigationHistory()
    first.activate(a)
    // A second window shares localStorage but keeps its own in-memory visit order.
    const tab = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('disabled') })
    const second = new NavigationHistory()
    tab.mockRestore()
    second.remember(b)
    second.activate(b)
    expect(first.drafts()).toEqual([a, b])
    expect(second.drafts()).toEqual([b, a])
    first.activate(a)
    expect(second.drafts()).toEqual([b, a])
    expect(first.last()).toEqual({ host: b.host, workspaceId: b.workspaceId, scope: b.scope, preset: b.preset })
    second.forget(a.id)
    expect(first.drafts()).toEqual([b])
    first.visit(b.id)
    expect(second.drafts()).toEqual([])
  })

  it('replaces only drafts for the same scoped provider, host, workspace and preset or the same Session', () => {
    const history = new NavigationHistory()
    const rows = [
      { ...b, id: sid('provider'), host: { ...b.host, providerId: 'other' } },
      { ...b, id: sid('host'), host: { ...b.host, hostId: 'other' } },
      { ...b, id: sid('scope'), scope: 'other' },
      { ...b, id: sid('workspace'), workspaceId: brandString<WorkspaceId>('other') },
      { ...b, id: sid('preset'), preset: 'other' },
    ]
    history.activate(b)
    for (const row of rows) history.activate(row)
    const replacement = { ...b, id: sid('new') }
    history.activate(replacement)
    expect(history.drafts()).toEqual([replacement, ...rows.reverse()])
    history.activate({ ...replacement, scope: 'moved' })
    expect(history.drafts()).toEqual([{ ...replacement, scope: 'moved' }, ...rows])
  })

  it('stores only routing data and ignores malformed persisted rows', () => {
    const history = new NavigationHistory()
    const row = { ...a, document: 'private text', host: { ...a.host, label: 'private label' } }
    history.activate(row)
    history.remember(row)
    expect(JSON.stringify(localStorage)).not.toContain('private')
    for (const key of Object.keys(localStorage)) localStorage.setItem(key, JSON.stringify([null, { ...a, scope: 3 }]))
    expect(new NavigationHistory().drafts()).toEqual([])
    expect(new NavigationHistory().last()).toBeUndefined()
    for (const key of Object.keys(localStorage)) localStorage.setItem(key, '{')
    expect(new NavigationHistory().drafts()).toEqual([])
  })

  it('continues in memory if the browser rejects storage writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const history = new NavigationHistory()
    history.activate(a)
    history.remember(a)
    history.visit(b.id)
    expect(history.drafts()).toEqual([a])
    expect(history.previous()).toEqual([b.id])
    expect(history.last()).toEqual({ host: a.host, workspaceId: a.workspaceId })
  })
})
