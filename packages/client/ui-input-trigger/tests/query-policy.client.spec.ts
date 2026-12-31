import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { ComposerOccurrenceId } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import {
  createServiceBench, decision, deferredSource, policyOf, readySource,
  type PolicyDecision,
} from './query-policy-fixture.client.ts'

const tick = () => Promise.resolve()

describe('registerQueryPolicy lifecycle', () => {
  it('registers per trigger, rejects duplicate registrations, and returns an idempotent disposer', async () => {
    const { inputTriggers } = await createServiceBench()
    const at = policyOf(() => decision('all')).policy
    const slash = policyOf(() => undefined).policy
    const disposeAt = inputTriggers.registerQueryPolicy('@', at)
    expect(typeof disposeAt).toBe('function')
    expect(() => inputTriggers.registerQueryPolicy('@', policyOf(() => decision('all')).policy))
      .toThrow(/already registered/i)
    const disposeSlash = inputTriggers.registerQueryPolicy('/', slash)
    expect(typeof disposeSlash).toBe('function')
    disposeAt()
    disposeAt()
    expect(typeof inputTriggers.registerQueryPolicy('@', at)).toBe('function')
    disposeSlash()
  })

  it('keeps policy registration isolated per service instance (no module singleton)', async () => {
    const first = await createServiceBench()
    const second = await createServiceBench()
    first.inputTriggers.registerQueryPolicy('@', policyOf(() => decision('sessions')).policy)
    const secondPolicy = policyOf(() => decision('all'))
    expect(() => second.inputTriggers.registerQueryPolicy('@', secondPolicy.policy)).not.toThrow()
    expect(typeof second.inputTriggers.registerQueryPolicy('/', policyOf(() => undefined).policy))
      .toBe('function')
  })

  it('closes only the matching trigger menu and aborts only its in-flight request on policy change', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const at = deferredSource('@', 'reference', { supportsReferenceScope: true })
    const slash = deferredSource('/', 'command')
    inputTriggers.registerSource(at.source)
    inputTriggers.registerSource(slash.source)
    const ca = inputTriggers.sessionOf(mint('a').actx)
    const cb = inputTriggers.sessionOf(mint('b').actx)
    ca.track('@a', 2, { tier: 'plain' }, 1)
    cb.track('/c', 2, { tier: 'plain' }, 1)
    await tick()
    expect(ca.menu.getSnapshot().open).toBe(true)
    expect(cb.menu.getSnapshot().open).toBe(true)
    const firstAt = at.pending[0]!
    const firstSlash = slash.pending[0]!

    const dispose = inputTriggers.registerQueryPolicy('@', policyOf(() => decision('all')).policy)
    expect(ca.menu.getSnapshot().open).toBe(false)
    expect(firstAt.signal.aborted).toBe(true)
    expect(cb.menu.getSnapshot().open).toBe(true)
    expect(firstSlash.signal.aborted).toBe(false)

    ca.track('@b', 2, { tier: 'plain' }, 2)
    await tick()
    expect(ca.menu.getSnapshot().open).toBe(true)
    expect(at.pending).toHaveLength(2)
    const secondAt = at.pending[1]!

    dispose()
    expect(ca.menu.getSnapshot().open).toBe(false)
    expect(secondAt.signal.aborted).toBe(true)
    expect(cb.menu.getSnapshot().open).toBe(true)
    expect(firstSlash.signal.aborted).toBe(false)

    ca.track('@c', 2, { tier: 'plain' }, 3)
    await tick()
    expect(ca.menu.getSnapshot().open).toBe(true)
    expect(at.pending).toHaveLength(3)
    expect(at.pending[2]!.request.referenceScope).toBeUndefined()
    expect(at.pending[2]!.request.doubleAt).toBeUndefined()
    expect(cb.menu.getSnapshot().open).toBe(true)
  })

  it('releases a ctx.effect policy on unload without dropping registered sources', async () => {
    const { root, inputTriggers, mint } = await createServiceBench()
    const at = deferredSource('@', 'reference', { supportsReferenceScope: true })
    inputTriggers.registerSource(at.source)
    const controller = inputTriggers.sessionOf(mint('a').actx)
    const { policy, requests } = policyOf(request => decision(
      /\s/u.test(request.query) ? 'sessions' : 'all',
      { multiWord: /\s/u.test(request.query) },
    ))
    const fiber = root.plugin({
      apply(pluginCtx: Context) {
        pluginCtx.effect(() => inputTriggers.registerQueryPolicy('@', policy), 'test: query policy')
      },
    })
    await fiber.await()

    controller.track('@a b', 4, { tier: 'plain' }, 1)
    await tick()
    expect(controller.menu.getSnapshot().open).toBe(true)
    expect(requests.at(-1)).toMatchObject({ query: 'a b', doubleAt: false })
    expect(at.pending[0]!.request.referenceScope).toBe('sessions')
    const pending = at.pending[0]!

    await fiber.dispose()
    expect(controller.menu.getSnapshot().open).toBe(false)
    expect(pending.signal.aborted).toBe(true)

    const calls = requests.length
    controller.track('@x', 2, { tier: 'plain' }, 2)
    await tick()
    expect(requests).toHaveLength(calls)
    expect(controller.menu.getSnapshot().open).toBe(true)
    expect(at.pending).toHaveLength(2)
    expect(at.pending[1]!.request.referenceScope).toBeUndefined()
  })
})

describe('native fallback without a query policy', () => {
  it('keeps single @ on native grammar without scope fields or multiword lookup', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const ref = readySource('@', 'reference', [{ name: 'README.md' }])
    const candidates = vi.spyOn(ref.source, 'candidates')
    inputTriggers.registerSource(ref.source)
    const controller = inputTriggers.sessionOf(mint('a').actx)

    controller.track('@dsh', 4, { tier: 'plain' }, 1)
    await tick()
    expect(candidates).toHaveBeenCalledOnce()
    const request = candidates.mock.calls[0]![1]
    expect(request).toMatchObject({ query: 'dsh' })
    expect(request.referenceScope).toBeUndefined()
    expect(request.doubleAt).toBeUndefined()
    expect(controller.menu.getSnapshot().hit).toMatchObject({ trigger: '@', query: 'dsh' })
    expect(controller.menu.getSnapshot().hit?.referenceScope).toBeUndefined()
    expect(controller.menu.getSnapshot().hit?.multiWord).toBeUndefined()
    expect(controller.menu.getSnapshot().open).toBe(true)

    controller.track('@dsh notes', 10, { tier: 'plain' }, 2)
    expect(controller.menu.getSnapshot().open).toBe(false)
  })

  it('keeps literal @@ as a session snapshot with explicit empty protection', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const at = deferredSource('@', 'reference', { supportsReferenceScope: true })
    inputTriggers.registerSource(at.source)
    const controller = inputTriggers.sessionOf(mint('a').actx)

    controller.track('@@a  b', 6, { tier: 'plain' }, 1)
    await tick()
    expect(at.pending).toHaveLength(1)
    expect(at.pending[0]!.request).toMatchObject({
      query: 'a  b', doubleAt: true, referenceScope: 'sessions',
    })
    expect(controller.menu.getSnapshot().open).toBe(true)
    expect(controller.menu.getSnapshot().hit).toMatchObject({
      trigger: '@', query: 'a  b', doubleAt: true, referenceScope: 'sessions',
    })
    at.pending[0]!.resolve([])
    await tick()
    expect(controller.menu.getSnapshot().open).toBe(true)
    expect(controller.menu.getSnapshot().highlight).toBeNull()
    expect(controller.arbitrate('enter', false)).toBe('consumed')
  })
})

describe('injected query policy behavior', () => {
  it('passes previous hit state into resolve, filters scoped sources, and ignores late results', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const scoped = deferredSource('@', 'reference', { supportsReferenceScope: true })
    const unscoped = deferredSource('@', 'plain')
    inputTriggers.registerSource(scoped.source)
    inputTriggers.registerSource(unscoped.source)
    const { policy, requests } = policyOf((request) => {
      const scope = request.selectedScope ?? request.previousScope ?? 'all'
      return decision(scope, { explicitSession: scope === 'sessions' && request.selectedScope !== undefined })
    })
    inputTriggers.registerQueryPolicy('@', policy)
    const controller = inputTriggers.sessionOf(mint('a').actx)

    controller.track('@rel', 4, { tier: 'plain' }, 1)
    await tick()
    expect(requests[0]).toMatchObject({ query: 'rel', doubleAt: false })
    expect(requests[0]!.previousScope).toBeUndefined()
    expect(requests[0]!.previousExplicit).toBeUndefined()
    expect(requests[0]!.selectedScope).toBeUndefined()
    expect(scoped.pending[0]!.request.referenceScope).toBe('all')
    expect(unscoped.pending[0]!.request.referenceScope).toBe('all')
    const allRequest = scoped.pending[0]!

    controller.setReferenceScope('files')
    expect(requests[1]).toMatchObject({
      query: 'rel', doubleAt: false, previousScope: 'all', selectedScope: 'files',
    })
    expect(requests[1]!.previousExplicit).toBe(false)
    expect(allRequest.signal.aborted).toBe(true)
    await tick()
    expect(controller.menu.getSnapshot().hit).toMatchObject({ query: 'rel', span: { start: 0, end: 4 } })
    expect(scoped.pending).toHaveLength(2)
    expect(unscoped.pending).toHaveLength(1)
    const filesRequest = scoped.pending[1]!
    expect(filesRequest.request.referenceScope).toBe('files')

    controller.setReferenceScope('sessions')
    expect(requests[2]).toMatchObject({
      query: 'rel', previousScope: 'files', previousExplicit: false, selectedScope: 'sessions',
    })
    expect(filesRequest.signal.aborted).toBe(true)
    await tick()
    expect(controller.menu.getSnapshot().hit).toMatchObject({ query: 'rel', span: { start: 0, end: 4 } })
    expect(scoped.pending).toHaveLength(3)
    const sessionsRequest = scoped.pending[2]!
    expect(sessionsRequest.request.referenceScope).toBe('sessions')

    filesRequest.resolve([{ name: 'late-file' }])
    await tick()
    expect(controller.menu.getSnapshot().groups.find(group => group.source === 'reference')?.items).toEqual([])
    sessionsRequest.resolve([{ name: 'session-row' }])
    await tick()
    expect(controller.menu.getSnapshot().groups.find(group => group.source === 'reference')?.items)
      .toEqual([{ name: 'session-row' }])
  })

  it('honors multiword sessions, keepEmpty, consumeEmpty, and dismissed suppression', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const ref = readySource('@', 'reference', [])
    const candidates = vi.spyOn(ref.source, 'candidates')
    inputTriggers.registerSource({ ...ref.source, supportsReferenceScope: true })
    const { policy, requests } = policyOf((request) => {
      const multiWord = /\s/u.test(request.query)
      if (request.doubleAt) {
        return decision('sessions', { explicitSession: true, multiWord, consumeEmpty: true, keepEmpty: true })
      }
      if (multiWord) return decision('sessions', { multiWord: true, consumeEmpty: true })
      return decision('all')
    })
    inputTriggers.registerQueryPolicy('@', policy)
    const controller = inputTriggers.sessionOf(mint('a').actx)
    const type = (text: string, revision: number) => {
      controller.track(text, text.length, { tier: 'plain' }, revision)
    }

    type('@release notes', 1)
    await tick()
    expect(requests[0]).toMatchObject({ query: 'release notes', doubleAt: false })
    expect(controller.menu.getSnapshot().open).toBe(false)
    expect(candidates).toHaveBeenCalledTimes(1)

    type('@release notes more', 2)
    await tick()
    expect(controller.menu.getSnapshot().open).toBe(false)
    expect(candidates).toHaveBeenCalledTimes(1)

    type('@release', 3)
    await tick()
    expect(controller.menu.getSnapshot().open).toBe(false)

    type('@@release notes', 4)
    await tick()
    expect(requests.at(-1)).toMatchObject({ query: 'release notes', doubleAt: true })
    expect(controller.menu.getSnapshot().open).toBe(true)
    expect(controller.menu.getSnapshot().highlight).toBeNull()
    expect(controller.arbitrate('enter', true)).toBe('pass')
    expect(controller.arbitrate('enter', false)).toBe('consumed')

    controller.arbitrate('escape', false)
    type('@@release notes more', 5)
    expect(controller.menu.getSnapshot().open).toBe(false)
  })

  it('keeps empty selected files and explicit-session menus open per policy', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const ref = deferredSource('@', 'reference', { supportsReferenceScope: true })
    inputTriggers.registerSource(ref.source)
    const { policy } = policyOf((request) => {
      if (request.selectedScope === 'files') return decision('files', { consumeEmpty: true, keepEmpty: true })
      if (request.selectedScope === 'sessions') {
        return decision('sessions', { explicitSession: true, consumeEmpty: true, keepEmpty: true })
      }
      return decision('all')
    })
    inputTriggers.registerQueryPolicy('@', policy)
    const controller = inputTriggers.sessionOf(mint('a').actx)

    controller.track('@x', 2, { tier: 'plain' }, 1)
    await tick()
    controller.setReferenceScope('files')
    await tick()
    const filesRequest = ref.pending.at(-1)!
    expect(filesRequest.request.referenceScope).toBe('files')
    filesRequest.resolve([])
    await tick()
    expect(controller.menu.getSnapshot().open).toBe(true)

    controller.setReferenceScope('sessions')
    await tick()
    const sessionsRequest = ref.pending.at(-1)!
    expect(sessionsRequest.request.referenceScope).toBe('sessions')
    sessionsRequest.resolve([])
    await tick()
    expect(controller.menu.getSnapshot().open).toBe(true)
    expect(controller.menu.getSnapshot().highlight).toBeNull()
    expect(controller.arbitrate('enter', false)).toBe('consumed')
  })

  it('isolates previous state by composer and trigger start and lets policy close files on multiword', async () => {
    vi.useFakeTimers()
    try {
      const { inputTriggers, mint } = await createServiceBench()
      const ref = deferredSource('@', 'reference', { supportsReferenceScope: true })
      inputTriggers.registerSource(ref.source)
      const { policy, requests } = policyOf((request) => {
        const multiWord = /\s/u.test(request.query)
        if (request.selectedScope !== undefined) {
          return decision(request.selectedScope, { explicitSession: request.selectedScope === 'sessions' })
        }
        if (multiWord) {
          if (request.previousScope === 'files') return undefined
          return decision('sessions', {
            explicitSession: request.previousExplicit === true,
            multiWord: true,
            consumeEmpty: true,
            keepEmpty: request.previousExplicit === true,
          })
        }
        return decision(request.previousScope ?? 'all', { explicitSession: request.previousExplicit === true })
      })
      inputTriggers.registerQueryPolicy('@', policy)
      const controller = inputTriggers.sessionOf(mint('a').actx)
      const composerA = 'composer-a' as ComposerOccurrenceId
      const composerB = 'composer-b' as ComposerOccurrenceId

      controller.track('@ab', 3, { tier: 'plain' }, 1, composerA)
      vi.runAllTimers()
      await tick()
      controller.setReferenceScope('files')
      await tick()
      expect(requests.at(-1)).toMatchObject({ query: 'ab', selectedScope: 'files' })

      controller.track('@abc', 4, { tier: 'plain' }, 2, composerA)
      vi.runAllTimers()
      await tick()
      expect(requests.at(-1)).toMatchObject({ query: 'abc', previousScope: 'files' })
      expect(requests.at(-1)!.previousExplicit).toBe(false)

      controller.track('say @abc', 8, { tier: 'plain' }, 3, composerA)
      vi.runAllTimers()
      await tick()
      expect(requests.at(-1)).toMatchObject({ query: 'abc' })
      expect(requests.at(-1)!.previousScope).toBeUndefined()
      expect(requests.at(-1)!.previousExplicit).toBeUndefined()

      controller.dismiss()
      controller.track('@solo', 5, { tier: 'plain' }, 4, composerA)
      vi.runAllTimers()
      await tick()
      controller.setReferenceScope('sessions')
      await tick()
      expect(requests.at(-1)).toMatchObject({ query: 'solo', selectedScope: 'sessions' })

      controller.track('@solo', 5, { tier: 'plain' }, 5, composerB)
      vi.runAllTimers()
      await tick()
      expect(requests.at(-1)).toMatchObject({ query: 'solo' })
      expect(requests.at(-1)!.previousScope).toBeUndefined()
      expect(requests.at(-1)!.previousExplicit).toBeUndefined()

      controller.track('@files', 6, { tier: 'plain' }, 6, composerA)
      vi.runAllTimers()
      await tick()
      controller.setReferenceScope('files')
      await tick()
      const before = ref.pending.length
      controller.track('@files notes', 12, { tier: 'plain' }, 7, composerA)
      vi.runAllTimers()
      await tick()
      expect(requests.at(-1)).toMatchObject({ query: 'files notes', previousScope: 'files' })
      expect(controller.menu.getSnapshot().open).toBe(false)
      expect(ref.pending).toHaveLength(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('isolates policy state across sessions when switching views', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const ref = deferredSource('@', 'reference', { supportsReferenceScope: true })
    inputTriggers.registerSource(ref.source)
    const { policy, requests } = policyOf((request) => {
      const scope = request.selectedScope ?? request.previousScope ?? 'all'
      return decision(scope, { explicitSession: scope === 'sessions' && request.selectedScope !== undefined })
    })
    inputTriggers.registerQueryPolicy('@', policy)
    const a = inputTriggers.sessionOf(mint('a').actx)
    const b = inputTriggers.sessionOf(mint('b').actx)

    a.track('@x', 2, { tier: 'plain' }, 1)
    await tick()
    a.setReferenceScope('sessions')
    await tick()
    expect(a.menu.getSnapshot().hit).toMatchObject({ referenceScope: 'sessions', explicitSession: true })

    b.track('@x', 2, { tier: 'plain' }, 1)
    await tick()
    expect(requests.at(-1)).toMatchObject({ query: 'x' })
    expect(requests.at(-1)!.previousScope).toBeUndefined()
    expect(requests.at(-1)!.previousExplicit).toBeUndefined()
    expect(b.menu.getSnapshot().hit).toMatchObject({ referenceScope: 'all', explicitSession: false })
    expect(a.menu.getSnapshot().hit).toMatchObject({ referenceScope: 'sessions', explicitSession: true })
  })

  it('rejects policy breadth across quotes, newlines, placeholders, paths, triggers, and doubleAt overrides', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const ref = deferredSource('@', 'reference', { supportsReferenceScope: true })
    inputTriggers.registerSource(ref.source)
    const { policy: greedy, requests: calls } = policyOf(() => {
      const result: PolicyDecision & { doubleAt: boolean } = {
        ...decision('sessions', { explicitSession: true, multiWord: true, consumeEmpty: true, keepEmpty: true }),
        doubleAt: false,
      }
      return result
    })
    inputTriggers.registerQueryPolicy('@', greedy)
    const controller = inputTriggers.sessionOf(mint('a').actx)

    controller.track('@x', 2, { tier: 'plain' }, 1)
    await tick()
    expect(ref.pending.at(-1)!.request.doubleAt).toBeUndefined()
    expect(controller.menu.getSnapshot().hit?.doubleAt).toBeUndefined()

    controller.track('@@x', 3, { tier: 'plain' }, 2)
    await tick()
    expect(ref.pending.at(-1)!.request.doubleAt).toBe(true)
    expect(controller.menu.getSnapshot().hit?.doubleAt).toBe(true)

    controller.track('read @"a b', 11, { tier: 'plain' }, 3)
    await tick()
    const quoted = ref.pending.at(-1)!.request
    expect(quoted).toMatchObject({ quoted: true })
    expect(quoted.referenceScope).toBeUndefined()
    expect(controller.menu.getSnapshot().hit?.multiWord).toBeUndefined()

    const before = ref.pending.length
    controller.track('@foo\nbar', 8, { tier: 'plain' }, 4)
    expect(controller.menu.getSnapshot().open).toBe(false)
    controller.track('@foo\ufffc bar', 9, { tier: 'plain' }, 5)
    expect(controller.menu.getSnapshot().open).toBe(false)
    controller.track('@src/a b', 8, { tier: 'plain' }, 6)
    expect(controller.menu.getSnapshot().open).toBe(false)
    expect(ref.pending).toHaveLength(before)

    controller.track('@a @b', 5, { tier: 'plain' }, 7)
    await tick()
    expect(ref.pending.at(-1)!.request.query).toBe('b')
    expect(controller.menu.getSnapshot().hit?.span).toMatchObject({ start: 3, end: 5 })

    const slashCalls = calls.length
    controller.track('/cmd', 4, { tier: 'plain' }, 8)
    expect(calls).toHaveLength(slashCalls)
  })

  it('falls back to native grammar when the policy declines single @ while literal @@ keeps its snapshot', async () => {
    const { inputTriggers, mint } = await createServiceBench()
    const ref = deferredSource('@', 'reference', { supportsReferenceScope: true })
    inputTriggers.registerSource(ref.source)
    const { policy, requests } = policyOf((request) => {
      if (request.doubleAt || request.query === 'path/') return undefined
      return decision('all')
    })
    inputTriggers.registerQueryPolicy('@', policy)
    const controller = inputTriggers.sessionOf(mint('a').actx)

    controller.track('@path/', 6, { tier: 'plain' }, 1)
    await tick()
    expect(requests.at(-1)?.query).toBe('path/')
    expect(ref.pending.at(-1)!.request.query).toBe('path/')
    expect(ref.pending.at(-1)!.request.referenceScope).toBeUndefined()
    expect(controller.menu.getSnapshot().hit?.referenceScope).toBeUndefined()

    controller.track('@@', 2, { tier: 'plain' }, 2)
    await tick()
    expect(requests.at(-1)).toMatchObject({ query: '', doubleAt: true })
    expect(ref.pending.at(-1)!.request).toMatchObject({
      query: '', doubleAt: true, referenceScope: 'sessions',
    })
    expect(controller.menu.getSnapshot().open).toBe(true)
  })

  it('treats dismiss as blur, leaves IME untouched, and contains failed candidate requests', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { inputTriggers, mint } = await createServiceBench()
      const ref = deferredSource('@', 'reference', { supportsReferenceScope: true })
      inputTriggers.registerSource(ref.source)
      const { policy } = policyOf(request => decision(
        /\s/u.test(request.query) ? 'sessions' : 'all',
        { multiWord: /\s/u.test(request.query) },
      ))
      inputTriggers.registerQueryPolicy('@', policy)
      const a = mint('a')
      const controller = inputTriggers.sessionOf(a.actx)
      const edits: unknown[] = []
      a.actx.on('slash/input-insert-reference', (request) => { edits.push(request); return true })
      a.actx.on('slash/input-insert-text', (request) => { edits.push(request); return true })
      a.actx.on('slash/input-begin-command', (request) => { edits.push(request); return true })

      controller.track('@a b', 4, { tier: 'plain' }, 1)
      await tick()
      const first = ref.pending[0]!
      expect(controller.menu.getSnapshot().open).toBe(true)
      for (const key of ['up', 'down', 'enter', 'escape', 'tab'] as const) {
        expect(controller.arbitrate(key, true)).toBe('pass')
      }
      expect(controller.menu.getSnapshot().open).toBe(true)
      expect(first.signal.aborted).toBe(false)

      controller.dismiss()
      expect(controller.menu.getSnapshot().open).toBe(false)
      expect(first.signal.aborted).toBe(true)
      first.resolve([{ name: 'late' }])
      await tick()
      expect(controller.menu.getSnapshot().open).toBe(false)
      expect(controller.menu.getSnapshot().groups).toEqual([])

      controller.track('@a b', 4, { tier: 'plain' }, 1)
      expect(controller.menu.getSnapshot().open).toBe(false)
      controller.track('@a bc', 5, { tier: 'plain' }, 2)
      await tick()
      expect(controller.menu.getSnapshot().open).toBe(true)
      const failed = ref.pending.at(-1)!
      failed.reject(new Error('candidate boom'))
      await tick()
      expect(controller.menu.getSnapshot().open).toBe(false)
      expect(edits).toEqual([])
    } finally {
      errorSpy.mockRestore()
    }
  })
})
