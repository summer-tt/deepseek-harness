import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { AgentPresetSeatController } from '../src/client/seat-store.ts'

function setup(initial = 'review') {
  const localRoster = { presets: [{ id: 'standard', isDefault: true }, { id: 'minimal' }, { id: 'edit' }] }
  const local = { ref: { providerId: 'core', hostId: 'local' }, readAgentPresets: async () => localRoster }
  const peer = { ref: { providerId: 'zen', hostId: 'cdev-a' }, readAgentPresets: async () => ({
    presets: [{ id: 'review', isDefault: true }, { id: 'edit' }],
  }) }
  const directory = createSnapshotStore({ pendingProviders: [], hosts: [local, peer].map(({ ref }) => ({
    ref, phase: 'ready', generation: 1, label: ref.hostId, capabilities: { connectBlank: true },
  })) })
  const draft = { id: 'draft' as SessionId, blank: true, projectionValues: { agentPreset: initial } }
  const other = { id: 'other' as SessionId, blank: true, projectionValues: { agentPreset: 'standard' } }
  const hosts = { local, directory, forSession: (id: SessionId) => id === draft.id ? peer : local }
  const select = vi.fn(async (_id: SessionId, value: string) => ({ ok: true, value }))
  const update = vi.fn()
  const ctx = {
    sessionHosts: hosts, get: (key: string) => key === 'sessionHosts' ? hosts : undefined,
    remote: { agentPresets: { select, list: async () => ({ ok: true, value: localRoster }) }, settings: { update } },
  }
  let current: typeof draft | undefined = draft
  const stage = { id: undefined, introduce: false }
  const seat = new AgentPresetSeatController(ctx as never, () => current, stage)
  const sibling = new AgentPresetSeatController(ctx as never, () => other, stage)
  return { seat, sibling, select, update, draft, directory, peer, stage,
    switchToLocal: () => { current = other }, detach: () => { current = undefined } }
}

describe('Session Host preset choices', () => {
  it('rejects other Hosts and nested IDs in a Zen Session even when returned by a mixed roster', async () => {
    const { seat, draft, peer, select } = setup('zr~35458358~standard')
    draft.id = 'zr~35458358~draft' as SessionId
    peer.readAgentPresets = async () => ({ presets: [
      { id: 'zr~35458358~standard', isDefault: true }, { id: 'zr~35458358~chat' },
      { id: 'zr~ab112233~chat' }, { id: 'standard' }, { id: 'zr~35458358~zr~ab112233~chat' }, { id: 'zr~35458358~' },
    ] })
    await seat.load()
    expect(seat.store.getSnapshot().options.map(row => row.id)).toEqual(['zr~35458358~standard', 'zr~35458358~chat'])
    await seat.select('zr~ab112233~chat')
    await seat.select('standard')
    expect(select).not.toHaveBeenCalled()
    await seat.select('zr~35458358~chat')
    expect(select).toHaveBeenCalledExactlyOnceWith(draft.id, 'zr~35458358~chat')
  })

  it('loads independent rosters and never writes defaults when restoring two windows', async () => {
    const { seat, sibling, select, update, draft } = setup()
    await Promise.all([seat.load(), sibling.load()])
    expect(seat.store.getSnapshot().options.map(row => row.id)).toEqual(['review', 'edit'])
    expect(sibling.store.getSnapshot().options.map(row => row.id)).toEqual(['standard', 'minimal', 'edit'])
    expect(select).not.toHaveBeenCalled()
    await seat.select('edit')
    expect(select).toHaveBeenCalledExactlyOnceWith(draft.id, 'edit')
    expect(sibling.store.getSnapshot().current).toBe('standard')
    expect(update).not.toHaveBeenCalled()
  })

  it('reports an unavailable saved preset without silently selecting either default', async () => {
    const { seat, select, update } = setup('retired')
    await seat.load()
    expect(seat.store.getSnapshot().error).toBeTruthy()
    expect(select).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('keeps the watched Host preset visible and rejects selection until the refreshed roster arrives', async () => {
    const { seat, select, directory, peer, draft } = setup()
    const stop = seat.watchHost()
    try {
      await seat.load()
      const { options, current } = seat.store.getSnapshot()
      expect(current).toBe('review')
      const before = directory.getSnapshot()
      directory.set({ ...before, hosts: before.hosts.map(host => host.ref === peer.ref
        ? { ...host, phase: 'offline', generation: 2 } : host) })
      expect(seat.store.getSnapshot()).toMatchObject({ current, options })
      await seat.select('edit')
      expect(select).not.toHaveBeenCalled()
      const refresh = Promise.withResolvers<Awaited<ReturnType<typeof peer.readAgentPresets>>>()
      const roster = await peer.readAgentPresets()
      peer.readAgentPresets = () => refresh.promise
      directory.set({ ...before, hosts: before.hosts.map(host => host.ref === peer.ref
        ? { ...host, generation: 3 } : host) })
      expect(seat.store.getSnapshot()).toMatchObject({ current, options })
      await seat.select('edit')
      expect(select).not.toHaveBeenCalled()
      refresh.resolve({ presets: [...roster.presets, { id: 'new' }] })
      await vi.waitFor(() => { expect(seat.store.getSnapshot().options.map(row => row.id)).toContain('new') })
      await seat.select('edit')
      expect(select).toHaveBeenCalledExactlyOnceWith(draft.id, 'edit')
    } finally {
      stop()
    }
  })

  it('does not send a displayed preset to a disconnected Host', async () => {
    const { seat, select, directory, peer } = setup()
    await seat.load()
    expect(seat.store.getSnapshot().options.some(row => row.id === 'edit')).toBe(true)
    const before = directory.getSnapshot()
    directory.set({ ...before, hosts: before.hosts.map(host => host.ref === peer.ref
      ? { ...host, phase: 'offline', generation: 2 } : host) })
    await seat.select('edit')
    expect(select).not.toHaveBeenCalled()
    expect(seat.store.getSnapshot().current).not.toBe('edit')
  })

  it('never applies a staged local preset to a remote blank even when both Hosts offer its id', async () => {
    const { seat, sibling, select } = setup()
    await Promise.all([seat.load(), sibling.load()])
    sibling.stage('edit', true)
    await seat.apply()
    expect(select).not.toHaveBeenCalled()
    expect(seat.store.getSnapshot().current).toBe('review')
  })

  it('notifies a manual remote blank pick only after that Host accepts it, without touching the local stage', async () => {
    const { seat, sibling, select, stage } = setup()
    await Promise.all([seat.load(), sibling.load()])
    const remember = vi.fn()

    await expect(seat.select('edit', remember)).resolves.toEqual({ kind: 'applied' })
    expect(select).toHaveBeenCalledExactlyOnceWith('draft', 'edit')
    expect(remember).toHaveBeenCalledExactlyOnceWith('draft')
    expect(stage.id).toBeUndefined()
    expect(sibling.store.getSnapshot().current).toBe('standard')

    remember.mockClear()
    select.mockClear()
    await expect(seat.select('review', remember)).resolves.toEqual({ kind: 'unchanged' })
    await seat.select('zr~ab112233~chat', remember)
    select.mockRejectedValueOnce(new Error('transport down'))
    await expect(seat.select('edit', remember)).resolves.toEqual({ kind: 'refused', reason: 'transport down' })
    select.mockResolvedValueOnce({ ok: true, value: 'review' })
    await expect(seat.select('edit', remember)).resolves.toEqual({ kind: 'unchanged' })
    expect(remember).not.toHaveBeenCalled()
    expect(stage.id).toBeUndefined()
  })

  it('ignores a manual pick while the seat is offline without notifying or staging it', async () => {
    const { seat, select, stage, directory, peer } = setup()
    await seat.load()
    const before = directory.getSnapshot()
    directory.set({ ...before, hosts: before.hosts.map(host => host.ref === peer.ref
      ? { ...host, phase: 'offline', generation: 2 } : host) })
    await seat.load()
    expect(seat.store.getSnapshot().offline).toBe(true)

    const remember = vi.fn()
    await expect(seat.select('edit', remember)).resolves.toEqual({ kind: 'unchanged' })
    await expect(seat.apply()).resolves.toEqual({ kind: 'unchanged' })
    expect(remember).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    expect(stage.id).toBeUndefined()
  })

  it('does not carry an earlier manual stage callback into a Settings default synchronization', async () => {
    const { sibling, select, stage } = setup()
    await sibling.load()
    const remember = vi.fn()
    sibling.stage('minimal', false, remember)
    await expect(sibling.syncBlankSession('other' as SessionId, 'minimal')).resolves.toBeUndefined()
    expect(remember).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledExactlyOnceWith('other', 'minimal')
    expect(stage.id).toBeUndefined()
  })

  it('does not stage a stale remote click for the next local blank after its seat detaches', async () => {
    const { seat, sibling, select, detach } = setup()
    await seat.load()
    expect(seat.store.getSnapshot().current).toBe('review')
    detach()
    await seat.select('edit')
    await sibling.load()
    expect(select).not.toHaveBeenCalled()
    expect(sibling.store.getSnapshot().current).toBe('standard')
  })

  it('keeps a local Settings default change scoped to a local blank', async () => {
    const { seat, sibling, select } = setup()
    await Promise.all([seat.load(), sibling.load()])
    for (const controller of [seat, sibling]) {
      const captured = controller.blankSessionId()
      if (captured !== undefined) await controller.syncBlankSession(captured, 'edit')
    }
    expect(select).toHaveBeenCalledExactlyOnceWith('other', 'edit')
    expect(seat.store.getSnapshot().current).toBe('review')
  })

  it('ignores a late selection from the previous Session after switching to local', async () => {
    const { seat, select, switchToLocal } = setup()
    await seat.load()
    const pending = Promise.withResolvers<{ ok: boolean; value: string }>()
    select.mockReturnValueOnce(pending.promise)
    const previous = seat.select('edit')
    await vi.waitFor(() => { expect(select).toHaveBeenCalledOnce() })
    switchToLocal()
    await seat.load()
    pending.resolve({ ok: true, value: 'edit' })
    await previous
    expect(seat.store.getSnapshot()).toMatchObject({ current: 'standard', busy: false, error: null })
    expect(select).toHaveBeenCalledOnce()
  })
})
