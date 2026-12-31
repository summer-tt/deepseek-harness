// @vitest-environment jsdom
/** The chatNavigation contract: two independent consumers, rebinding, disposal, the retired surface, and sequence arbitration. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChatNavigation } from '../src/client/chat/viewports.ts'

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

  it('exposes pending-sequence queries on the chatNavigation service and withdraws disposed owners', () => {
    const navigation = createChatNavigation()
    const owner = document.createElement('div')
    const other = document.createElement('div')
    expect(navigation.service.pendingSequence).toBeTypeOf('function')
    const first = navigation.service.registerPendingSequence(target => target === owner)
    const second = navigation.service.registerPendingSequence(target => target === owner)
    const unrelated = navigation.service.registerPendingSequence(target => target === other)

    expect(navigation.service.pendingSequence?.(owner)).toBe(true)
    expect(navigation.service.pendingSequence?.(document.createElement('div'))).toBe(false)

    first()
    expect(navigation.service.pendingSequence?.(owner)).toBe(true)
    second()
    expect(navigation.service.pendingSequence?.(owner)).toBe(false)
    expect(navigation.service.pendingSequence?.(other)).toBe(true)
    unrelated()
    expect(navigation.service.pendingSequence?.(other)).toBe(false)
  })

  it('keeps the service pending-sequence query per registry instance', () => {
    const first = createChatNavigation()
    const second = createChatNavigation()
    const owner = document.createElement('div')
    const dispose = first.service.registerPendingSequence(target => target === owner)

    expect(first.service.pendingSequence).toBeTypeOf('function')
    expect(second.service.pendingSequence).toBeTypeOf('function')
    expect(first.service.pendingSequence?.(owner)).toBe(true)
    expect(second.service.pendingSequence?.(owner)).toBe(false)
    dispose()
    expect(first.service.pendingSequence?.(owner)).toBe(false)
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
