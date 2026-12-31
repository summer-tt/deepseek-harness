// @vitest-environment jsdom
/** The chatNavigation contract: two independent consumers, rebinding, disposal, the retired surface, and sequence arbitration. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ShortcutFixedInput } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ChatTurnTarget } from '../src/client/contract/slots.ts'
import { createChatNavigation } from '../src/client/chat/viewports.ts'
import { installTranscriptJumps } from '../src/client/turn-shortcuts.ts'

const SID = 's1'

afterEach(() => {
  document.body.replaceChildren()
})

function view(variant: 'main' | 'embedded') {
  const root = document.createElement('div')
  document.body.append(root)
  return {
    sessionId: SID as never,
    variant,
    root,
    scrollport: root,
    pauseFollowing: vi.fn(() => () => {}),
    seek: vi.fn(async () => root),
  }
}

describe('createChatNavigation', () => {
  it('serves two independent consumers one snapshot and withdraws only the disposed view', () => {
    const navigation = createChatNavigation()
    const main = view('main')
    const embedded = view('embedded')
    const first: number[] = []
    const second: number[] = []
    const off = navigation.service.subscribe(() => { first.push(navigation.service.getSnapshot().length) })
    navigation.service.subscribe(() => { second.push(navigation.service.getSnapshot().length) })

    const disposeMain = navigation.register(main)
    navigation.register(embedded)
    expect(navigation.service.getSnapshot()).toEqual([main, embedded])

    disposeMain()
    expect(navigation.service.getSnapshot()).toEqual([embedded])
    // A repeated disposal is not a change, so no listener hears it.
    disposeMain()
    expect(navigation.service.getSnapshot()).toEqual([embedded])
    expect(first).toEqual([1, 2, 1])
    expect(second).toEqual([1, 2, 1])

    off()
    navigation.register(main)
    expect(first).toEqual([1, 2, 1])
    expect(second).toEqual([1, 2, 1, 2])
  })

  it('keeps one instance from seeing another instance’s views or sequence owners', () => {
    const first = createChatNavigation()
    const second = createChatNavigation()
    const owner = document.createElement('div')
    const dispose = first.service.registerPendingSequence(target => target === owner)
    first.register(view('main'))

    expect(second.service.getSnapshot()).toEqual([])
    expect(first.pendingSequence(owner)).toBe(true)
    expect(second.pendingSequence(owner)).toBe(false)
    dispose()
    expect(first.pendingSequence(owner)).toBe(false)
  })

  it('reports a pending sequence while any registered owner awaits that target', () => {
    const navigation = createChatNavigation()
    const owner = document.createElement('div')
    const other = document.createElement('div')
    const silent = navigation.service.registerPendingSequence(() => false)
    const waiting = navigation.service.registerPendingSequence(target => target === owner)
    expect(navigation.pendingSequence(owner)).toBe(true)
    expect(navigation.pendingSequence(other)).toBe(false)
    waiting()
    expect(navigation.pendingSequence(owner)).toBe(false)
    silent()
  })

  it('adapts the retired bookmark surface without carrying its richer position', async () => {
    const navigation = createChatNavigation()
    const root = document.createElement('div')
    const pauseForBookmark = vi.fn(() => () => {})
    const seek = vi.fn(async () => root)
    const dispose = navigation.registerLegacy({
      sessionId: SID as never, variant: 'main', root, scrollport: root, pauseForBookmark, seek,
    })
    const [adapted] = navigation.service.getSnapshot()
    expect(adapted?.sessionId).toBe(SID)
    expect(adapted?.variant).toBe('main')

    const signal = new AbortController().signal
    await adapted!.seek({ sessionId: SID as never, seq: 7, key: 'node-7', part: 'reasoning',
      turnSeq: 3, pending: true, disclosures: ['detail'] }, signal)
    // offset, ratio, fingerprint and owner stay with the consumer; placement reads the rest.
    expect(seek).toHaveBeenCalledWith({ sessionId: SID, variant: 'main', seq: 7, key: 'node-7',
      part: 'reasoning', turnSeq: 3, pending: true, disclosures: ['detail'], offset: 0, fingerprint: '' }, signal)
    // A keyless target has no representation in a bookmark position and fails rather than guessing.
    expect(await adapted!.seek({ sessionId: SID as never, seq: 7 }, signal)).toBeNull()
    expect(seek).toHaveBeenCalledOnce()

    adapted!.pauseFollowing()()
    expect(pauseForBookmark).toHaveBeenCalledOnce()
    dispose()
    expect(navigation.service.getSnapshot()).toEqual([])
  })

  it('keeps following when the retired surface offers no pause', () => {
    const navigation = createChatNavigation()
    const root = document.createElement('div')
    navigation.registerLegacy({ sessionId: SID as never, variant: 'embedded', root, scrollport: root,
      seek: async () => root })
    const [adapted] = navigation.service.getSnapshot()
    expect(adapted?.variant).toBe('embedded')
    expect(() => { adapted!.pauseFollowing()() }).not.toThrow()
  })
})

/** One focused transcript whose scrollport owns the pressed keys. */
function transcript() {
  const port = document.createElement('div')
  port.setAttribute('data-conversation-scroll', '')
  const element = document.createElement('div')
  element.tabIndex = -1
  port.append(element)
  document.body.append(port)
  element.focus()
  const jumpToEdge = vi.fn()
  const navigate = vi.fn()
  const target: ChatTurnTarget = { element, occurrence: 'main', jumpToEdge, navigate }
  return { element, jumpToEdge, targets: new Set<ChatTurnTarget>([target]) }
}

interface Press {
  readonly code: string
  readonly shift?: boolean
  readonly repeat?: boolean
}

/**
 * Deliver one locally arbitrated key press to the transcript jumps.
 * @param listener - observer installed by the jumps.
 * @param target - keyboard target of the press.
 * @returns whether the jumps consumed it.
 */
function deliver(listener: (input: ShortcutFixedInput) => void, target: Element, press: Press): boolean {
  let consumed = false
  listener({
    type: 'keydown',
    gesture: { code: press.code, control: false, alt: false, shift: press.shift ?? false, meta: false,
      repeat: press.repeat ?? false, composing: false, defaultPrevented: false },
    context: { source: 'keyboard', region: 'page', modal: null, target },
    consume() { consumed = true },
  })
  return consumed
}

/**
 * Install the transcript jumps over a directly driven fixed-input observer.
 * @param targets - mounted Chat views.
 * @param pendingSequence - asks whether another plugin awaits the next key on a target.
 * @returns the listener and the disposer.
 */
function jumps(targets: ReadonlySet<ChatTurnTarget>, pendingSequence: (target: Element) => boolean) {
  const listeners = new Set<(input: ShortcutFixedInput) => void>()
  const dispose = installTranscriptJumps({
    observeFixedInput(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    describeBinding: () => ({ binding: null, keys: [], issue: null, conflicts: [] }),
  }, targets, pendingSequence)
  return { dispose, press: (target: Element, press: Press) => {
    const consumed: boolean[] = []
    for (const listener of [...listeners]) consumed.push(deliver(listener, target, press))
    return consumed.some(Boolean)
  } }
}

describe('transcript jumps and a pending sequence', () => {
  it.each(['owner first', 'Core first'] as const)('yields every reserved key when registered %s', (order) => {
    const navigation = createChatNavigation()
    const { element, jumpToEdge, targets } = transcript()
    const awaiting = new Set<Element>()
    const registerOwner = () => navigation.service.registerPendingSequence(target => awaiting.has(target))
    // Core asks at press time, so neither registration order decides who owns a key.
    let installed: ReturnType<typeof jumps>
    if (order === 'owner first') {
      registerOwner()
      installed = jumps(targets, navigation.pendingSequence)
    } else {
      installed = jumps(targets, navigation.pendingSequence)
      registerOwner()
    }

    // mg and mG: the awaiting owner keeps both letters of its own sequence.
    for (const shift of [false, true]) {
      awaiting.add(element)
      expect(installed.press(element, { code: 'KeyM' })).toBe(false)
      expect(installed.press(element, { code: 'KeyG', shift })).toBe(false)
      expect(jumpToEdge).not.toHaveBeenCalled()
      awaiting.delete(element)
    }
    // 'g: the jump prefix itself is reserved while the owner awaits a letter.
    awaiting.add(element)
    expect(installed.press(element, { code: 'Quote' })).toBe(false)
    expect(installed.press(element, { code: 'KeyG' })).toBe(false)
    // dmg keeps every key of its own prefix.
    for (const code of ['KeyD', 'KeyM', 'KeyG']) expect(installed.press(element, { code })).toBe(false)
    expect(jumpToEdge).not.toHaveBeenCalled()

    // Escape belongs to the owner, which clears its own pending state; Core never claims it.
    expect(installed.press(element, { code: 'Escape' })).toBe(false)
    awaiting.delete(element)
    expect(installed.press(element, { code: 'KeyG' })).toBe(true)
    expect(jumpToEdge).not.toHaveBeenCalled()
    expect(installed.press(element, { code: 'KeyG' })).toBe(true)
    expect(jumpToEdge).toHaveBeenCalledTimes(1)
    expect(jumpToEdge).toHaveBeenLastCalledWith('start')
    expect(installed.press(element, { code: 'KeyG', shift: true })).toBe(true)
    expect(jumpToEdge).toHaveBeenLastCalledWith('end')

    installed.dispose()
  })

  it('reserves only the owner’s own target, and nothing once it withdraws', () => {
    const navigation = createChatNavigation()
    const { element, jumpToEdge, targets } = transcript()
    const other = document.createElement('div')
    document.body.append(other)
    const off = navigation.service.registerPendingSequence(target => target === other)
    const installed = jumps(targets, navigation.pendingSequence)

    // A pending sequence on another element never blocks this transcript.
    expect(installed.press(element, { code: 'KeyG' })).toBe(true)
    expect(installed.press(element, { code: 'KeyG' })).toBe(true)
    expect(jumpToEdge).toHaveBeenCalledTimes(1)

    off()
    installed.dispose()
    // After disposal the observer is gone, so no press reaches the jumps.
    expect(installed.press(element, { code: 'KeyG' })).toBe(false)
    expect(jumpToEdge).toHaveBeenCalledTimes(1)
  })

  it('keeps a pending sequence from being consumed after focus leaves the transcript', () => {
    const navigation = createChatNavigation()
    const { element, jumpToEdge, targets } = transcript()
    const awaiting = new Set<Element>()
    navigation.service.registerPendingSequence(target => awaiting.has(target))
    const installed = jumps(targets, navigation.pendingSequence)

    awaiting.add(element)
    element.blur()
    // Without focus the jumps never claim the key, whatever an owner reports.
    expect(installed.press(element, { code: 'KeyG' })).toBe(false)
    element.focus()
    expect(installed.press(element, { code: 'KeyG' })).toBe(false)
    awaiting.delete(element)
    expect(installed.press(element, { code: 'KeyG' })).toBe(true)
    expect(installed.press(element, { code: 'KeyG' })).toBe(true)
    expect(jumpToEdge).toHaveBeenCalledTimes(1)
    installed.dispose()
  })
})
