// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { ShortcutContext, ShortcutGesture } from '@deepseek-ai/dsh-client-shortcuts/client'
import { makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import { installKeyboard } from '../../shortcuts/src/client/dom.ts'
import type { ShortcutBinding } from '../../shortcuts/src/protocol.ts'
import { UiConversation } from '../src/client/conversation/assembly.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ConversationController } from '../src/client/service.ts'
import { installStopShortcut } from '../src/client/stop-shortcut.ts'
import { zh } from '../src/client/locales.ts'

const disposers: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  document.body.replaceChildren()
})

async function bench(shell: 'desktop' | 'web' = 'desktop', platform: 'linux' | 'macos' | 'windows' = 'linux') {
  const runtime = await SlotTestRuntime.create()
  disposers.push(() => runtime.dispose())
  const cancel = vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
  await runtime.sessions.add({ id: 's1', snapshot: { running: true }, session: { cancel }, events: [
    { type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } },
  ] })
  const reference = runtime.sessions.retain('s1' as SessionId)
  await reference.ready
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  const fiber = runtime.ctx.plugin(ConversationController, {
    input: hub, blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(2),
  })
  await fiber.await()
  const conversation = new UiConversation(runtime.ctx, runtime.sessions)
  const registry = new ShortcutRegistry(shell, platform)
  const keys = vi.fn()
  const stop = (sessionId: SessionId): void => {
    const scoped = runtime.sessions.scope(sessionId)!.get('conversation') as ConversationController
    void scoped.cancel()
  }
  const dispose = installStopShortcut(registry, runtime.sessions,
    binding => conversation.binding(binding).openTurn, runtime.ctx.uiSession, stop, () => 'Stop', keys)
  disposers.push(dispose, installKeyboard(window, registry, undefined, shell === 'desktop' && platform !== 'linux'))
  const root = document.createElement('div')
  root.dataset.conversationSession = 's1'
  root.dataset.conversationRegion = 'chat'
  root.tabIndex = -1
  document.body.append(root)
  const input = document.createElement('textarea')
  input.dataset.conversationRegion = 'composer'
  input.dataset.composerInput = ''
  root.append(input)
  input.focus()
  const press = (overrides: Partial<ShortcutGesture> = {}, context: Partial<ShortcutContext> = {}) => {
    const consume = vi.fn()
    registry.dispatch({ code: 'KeyD', control: true, alt: false, shift: true,
      meta: false, repeat: false, composing: false, defaultPrevented: false, ...overrides },
    { region: 'editable', modal: null, target: input, ...context }, consume)
    return consume
  }
  const configure = (binding: ShortcutBinding | null) => {
    registry.configure({ ...registry.config.getSnapshot(),
      revision: JSON.stringify(binding) as ReturnType<typeof registry.config.getSnapshot>['revision'],
      document: { schemaVersion: 1, profiles: { [`${shell}:${platform}`]: { 'response.stop': binding } } } })
  }
  return { runtime, cancel, input, root, press, dispose, registry, keys, configure,
    events: reference.binding.eventSource as MutableSessionEventSource }
}

describe('configurable stop routing', () => {
  it.each(['linux', 'macos', 'windows'] as const)('routes Desktop Control+Shift+D once from the composer on %s', async (platform) => {
    const b = await bench('desktop', platform)
    b.input.value = 'draft'
    b.input.setSelectionRange(1, 3)
    const send = (code: string, options: KeyboardEventInit = {}) => b.input.dispatchEvent(new KeyboardEvent('keydown', {
      code, bubbles: true, cancelable: true, ...options,
    }))
    send('Escape')
    send('Escape')
    expect(b.cancel).not.toHaveBeenCalled()
    expect(send('KeyD', { ctrlKey: true, shiftKey: true })).toBe(false)
    send('KeyD', { ctrlKey: true, shiftKey: true, repeat: true })
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(b.input)
    expect([b.input.value, b.input.selectionStart, b.input.selectionEnd]).toEqual(['draft', 1, 3])
  })

  it.each(['linux', 'macos', 'windows'] as const)('routes Web Mod+Alt+X to the focused transcript on %s', async (platform) => {
    const b = await bench('web', platform)
    b.root.focus()
    b.root.scrollTop = 240
    expect(b.root.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyX', bubbles: true, cancelable: true,
      altKey: true, metaKey: platform === 'macos', ctrlKey: platform !== 'macos' }))).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(b.root)
    expect(b.root.scrollTop).toBe(240)
  })

  it('updates the live tooltip and dispatch after rebinding, clearing and disposal', async () => {
    const b = await bench()
    expect(b.registry.fixedCatalog.getSnapshot()).toEqual([])
    expect(b.keys).toHaveBeenLastCalledWith(b.registry.catalog.getSnapshot()[0]!.keys)
    b.configure({ code: 'KeyS', modifiers: ['alt'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Alt', 'S'])
    expect(b.press()).not.toHaveBeenCalled()
    const rebound = { code: 'KeyS', control: false, shift: false, alt: true }
    expect(b.press(rebound)).toHaveBeenCalledOnce()
    b.configure(null)
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.press(rebound)).not.toHaveBeenCalled()
    b.dispose()
    expect(b.registry.catalog.getSnapshot()).toEqual([])
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('ignores composition, local consumption, stale focus, nested foreign sessions and protected controls', async () => {
    const b = await bench()
    b.press({ composing: true })
    b.press({ defaultPrevented: true })
    b.press({}, { modal: 'settings' })
    b.press({}, { region: 'terminal' })
    b.press({}, { source: 'webview' })
    b.press({}, { source: 'iframe' })
    b.root.focus()
    b.press()
    b.input.focus()
    for (const attribute of ['data-approval-key', 'inert', 'data-menu-popup']) {
      b.root.setAttribute(attribute, '')
      expect(b.press()).not.toHaveBeenCalled()
      b.root.removeAttribute(attribute)
    }
    b.input.removeAttribute('data-composer-input')
    expect(b.press()).not.toHaveBeenCalled()
    b.input.dataset.composerInput = ''
    b.input.dataset.conversationSession = 's2'
    expect(b.press()).not.toHaveBeenCalled()
    expect(b.cancel).not.toHaveBeenCalled()
  })

  it('blocks pending interaction only for the focused Session', async () => {
    const b = await bench()
    const publish = b.runtime.ctx.uiSession.registerPendingInteraction<SessionPendingInteractionBase>(() => 0)
    const remove = publish({ kind: 'approval', key: 'request-a', sessionId: 's1' as SessionId }, async () => {})
    expect(b.press()).not.toHaveBeenCalled()
    remove()
    const other = publish({ kind: 'approval', key: 'request-other', sessionId: 's2' as SessionId }, async () => {})
    b.press()
    expect(b.cancel).toHaveBeenCalledOnce()
    other()
  })

  it('requires a live, running Session and an open turn', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = false })
    expect(b.press()).not.toHaveBeenCalled()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = true })
    b.events.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(2), time: 2,
      data: { turn: 1, reason: { kind: 'completed' } } } })
    expect(b.press()).not.toHaveBeenCalled()
    b.events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 2 } } })
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.removed = true })
    expect(b.press()).not.toHaveBeenCalled()
    expect(b.cancel).not.toHaveBeenCalled()
  })

  it('uses the existing stop path for continuable children and excludes one-shot children', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'one-shot' } }
    })
    expect(b.press()).not.toHaveBeenCalled()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'continuable' } }
    })
    b.press()
    expect(b.cancel).toHaveBeenCalledOnce()
  })
})
