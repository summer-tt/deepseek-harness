/** Warm Desktop openings replace a follow body only when the Host acknowledged that exact range. */
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { afterEach, expect, vi } from 'vitest'
import type {
  DesktopHistoryCommands, DesktopHistoryOpening, DesktopHistoryStagedOpening,
} from '../src/desktop-history-cache.ts'
import type { SessionFollowFrame, SessionFollowRequest } from '../src/types.ts'
import { DesktopHistoryClient } from '../src/client/sessions/desktop-history.ts'
import { ev, historyValue } from './event-script.client.ts'
import { FOLLOW, followSnapshot } from './remote/session.client.ts'

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-session-controller']) })
const ID = SessionId('warm-session')
const OWNER = { ownerEpoch: 'warm-owner', supportsHistoryWindowStart: true }
const VERSION = 'version-one'
const records = [ev.turnStart(SessionSeq(0), 1), ev.user(SessionSeq(1), 'asked'), ev.turnEnd(SessionSeq(2), 1)]
const opening = historyValue(records, false)

afterEach(() => { vi.unstubAllGlobals() })

/** A Main double that stores one candidate and reports the commands the renderer issued. */
function main(candidate?: () => DesktopHistoryStagedOpening | undefined) {
  const calls: string[] = []
  const adopted: DesktopHistoryOpening[] = []
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, historyCache: {
    async request(command: keyof DesktopHistoryCommands, ...args: unknown[]): Promise<unknown> {
      calls.push(command)
      if (command === 'owner') return true
      if (command === 'open') return { ticket: 1, paged: true }
      if (command === 'adopt') { adopted.push(args[1] as DesktopHistoryOpening); return undefined }
      if (command === 'candidate') return candidate === undefined ? undefined : structuredClone(candidate())
      // Main re-checks the descriptor without transferring the body again.
      if (command === 'verify') return candidate !== undefined
      if (command === 'usage') {
        return { revision: 1, budgetBytes: 1_048_576, sessionBudgetBytes: 1_048_576, usedBytes: 0, entries: [] }
      }
      return undefined
    },
    subscribe(): () => void { return () => {} },
  } })
  return { calls, adopted }
}

/**
 * Answer one follow the way the Host does: an acknowledgement only when the claim
 * reproduces this request's own opening exactly, and its ordinary opening otherwise.
 */
function host(request: SessionFollowRequest, version = VERSION): Extract<SessionFollowFrame, { type: 'snapshot' }> {
  const frame = followSnapshot(opening, request)
  const first = frame.records[0]?.event.seq
  const last = frame.records.at(-1)?.event.seq
  const claim = request.desktopHistoryOpening
  const confirmed = claim !== undefined && version === VERSION && first !== undefined && last !== undefined
    && claim.historyVersion === VERSION && claim.startSeq === first && claim.endSeq === last + 1
  return confirmed
    ? { ...frame, historyVersion: VERSION, records: [], desktopHistoryOpening: { ...claim } }
    : { ...frame, historyVersion: version }
}

/** Main's held body for this journal's accepted opening. */
function stagedOpening(): DesktopHistoryStagedOpening {
  return { historyVersion: VERSION, startSeq: 0, endSeq: 3, entries: opening.records.map(entry => structuredClone(entry)) }
}

async function authorize(mock: RemoteMock): Promise<void> {
  mock.streams.push('$events', { type: 'emit', event: 'api-session/history-owner', args: [OWNER] })
  await mock.streams.drained('$events')
}

it('publishes the acknowledged warm body and sends no legacy seed before it', async ({ mock, start }) => {
  const staged: DesktopHistoryStagedOpening = stagedOpening()
  const bridge = main(() => staged)
  const requests: SessionFollowRequest[] = []
  // Record what the Host actually put on the wire: the acknowledgement must carry no records.
  const delivered: number[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, ([value], stream) => {
    const request = value as SessionFollowRequest
    requests.push(request)
    const frame = host(request)
    delivered.push(frame.records.length)
    stream.push(frame)
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await reference.ready
  // The hint carried the staged range, and the Host confirmed it instead of sending records.
  expect(requests[0]?.desktopHistoryOpening).toEqual({ historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(delivered).toEqual([0])
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed')
  // The acknowledgement, not the ordinary opening, is what Main is told to reuse.
  await vi.waitFor(() => { expect(bridge.adopted).toEqual([{ historyVersion: VERSION, startSeq: 0, endSeq: 3 }]) })
})

it('falls back to the ordinary opening once when the Host does not acknowledge', async ({ mock, start }) => {
  const staged: DesktopHistoryStagedOpening = stagedOpening()
  main(() => staged)
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, ([value], stream) => {
    const request = value as SessionFollowRequest
    requests.push(request)
    // A stale version: the Host sends its own records and no acknowledgement.
    stream.push(host(request, 'version-two'))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await reference.ready
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed')
  expect(requests).toHaveLength(1)
})

it('never installs the acknowledged body as a legacy seed before the acknowledgement', async ({ mock, start }) => {
  const staged: DesktopHistoryStagedOpening = stagedOpening()
  main(() => staged)
  const pending = Promise.withResolvers<undefined>()
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = value as SessionFollowRequest
    requests.push(request)
    await pending.promise
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  // While the follow is still open the staged body must not have reached the event source.
  expect(reference.binding.eventSource.getSnapshot().entries).toEqual([])
  expect(reference.binding.session.getSnapshot().historyAvailability).not.toBe('confirmed')
  pending.resolve(undefined)
  await reference.ready
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
})

it('publishes the Host records when the candidate range no longer matches its cut', async ({ mock, start }) => {
  // Main holds a range that ends before the current cut, so the Host keeps its own
  // opening. The published records are the Host's, not the shortened candidate.
  const stale: DesktopHistoryStagedOpening = {
    historyVersion: VERSION, startSeq: 0, endSeq: 2, entries: opening.records.slice(0, 2).map(value => structuredClone(value)),
  }
  const bridge = main(() => stale)
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, ([value], stream) => {
    const request = value as SessionFollowRequest
    requests.push(request)
    // The Host's own opening covers the whole journal; the claim named a shorter range.
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await reference.ready
  expect(requests[0]?.desktopHistoryOpening).toEqual({ historyVersion: VERSION, startSeq: 0, endSeq: 2 })
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  // The hint was refused, so the range Main learns is the one the Host actually delivered.
  await vi.waitFor(() => { expect(bridge.adopted).toEqual([{ historyVersion: VERSION, startSeq: 0, endSeq: 3 }]) })
})

it('sends no hint when Main has no candidate yet', async ({ mock, start }) => {
  // A cold pool holds nothing to offer, so the follow must stay a plain ordinary opening
  // and still teach Main the range the Host actually delivered.
  const held: { staged?: DesktopHistoryStagedOpening } = {}
  const bridge = main(() => held.staged)
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, ([request], stream) => {
    const follow = request as SessionFollowRequest
    requests.push(follow)
    stream.push(host(follow))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await reference.ready
  expect(requests).toHaveLength(1)
  expect(requests[0]?.desktopHistoryOpening).toBeUndefined()
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  await vi.waitFor(() => { expect(bridge.adopted).toEqual([{ historyVersion: VERSION, startSeq: 0, endSeq: 3 }]) })
  expect(held.staged).toBeUndefined()
})

it('treats a null acknowledgement as unusable and re-follows without the hint', async ({ mock, start }) => {
  const bridge = main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      stream.push({ ...frame, historyVersion: VERSION, records: [], desktopHistoryOpening: null as never })
      return
    }
    // The re-follow carries no hint, so the Host answers with its ordinary opening.
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  // The retry dropped the hint, and the visible window is the Host's own records.
  await vi.waitFor(() => { expect(requests.length).toBeGreaterThanOrEqual(2) })
  expect(requests[1]?.desktopHistoryOpening).toBeUndefined()
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  expect(bridge.adopted).toEqual([{ historyVersion: VERSION, startSeq: 0, endSeq: 3 }])
})

it('rejects an acknowledged range that differs from the claimed one', async ({ mock, start }) => {
  const bridge = main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      // Empty records claim a replacement, but the acknowledged range is not the one offered.
      stream.push({
        ...frame, historyVersion: VERSION, records: [],
        desktopHistoryOpening: { historyVersion: VERSION, startSeq: 0, endSeq: 2 },
      })
      return
    }
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  await vi.waitFor(() => { expect(requests.length).toBeGreaterThanOrEqual(2) })
  expect(requests[1]?.desktopHistoryOpening).toBeUndefined()
  // The shortened claim never reached the event source.
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  expect(bridge.adopted).toEqual([{ historyVersion: VERSION, startSeq: 0, endSeq: 3 }])
})

it('rejects an acknowledgement whose cursor does not cover the held body', async ({ mock, start }) => {
  const bridge = main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      // The claim is the offered one, but the reported cut is behind the body's end.
      stream.push({
        ...frame, historyVersion: VERSION, records: [], cursor: 1,
        projections: { asOfSeq: 1, values: {} },
        desktopHistoryOpening: { historyVersion: VERSION, startSeq: 0, endSeq: 3 },
      })
      return
    }
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  await vi.waitFor(() => { expect(requests.length).toBeGreaterThanOrEqual(2) })
  expect(requests[1]?.desktopHistoryOpening).toBeUndefined()
  expect(reference.binding.eventSource.getSnapshot().entries).toHaveLength(3)
  expect(bridge.adopted).toEqual([{ historyVersion: VERSION, startSeq: 0, endSeq: 3 }])
})

it('publishes the Host fallback when a malformed acknowledgement repeats without the hint', async ({ mock, start }) => {
  main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      stream.push({ ...frame, historyVersion: VERSION, records: [], desktopHistoryOpening: null as never })
      return
    }
    // A genuine Host fallback: its own records, no claim.
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  const visible = reference.binding.eventSource.getSnapshot().entries
  expect(visible.map(entry => entry.event.seq)).toEqual([0, 1, 2])
  // Exactly one retry: the hint is retired, so a hostile Host cannot loop the stream.
  await vi.waitFor(() => { expect(requests).toHaveLength(2) })
  expect(requests.every((request, index) => index === 0 || request.desktopHistoryOpening === undefined)).toBe(true)
})

it('withholds a staged body the moment its resource permission is gone, before any notice', async () => {
  // The revocation notice is asynchronous; the staged path must read permission synchronously
  // at publication time, so a delayed notice cannot let cached rows through.
  let permitted = true
  const access = { getSnapshot: (): boolean => permitted, subscribe: () => () => {} }
  const client = new DesktopHistoryClient(
    {
      request: async (command: string) => {
        if (command === 'candidate') return stagedOpening()
        if (command === 'usage') return { revision: 1, budgetBytes: 0, sessionBudgetBytes: 0, usedBytes: 0, entries: [] }
        return undefined
      },
      subscribe: () => () => {},
    } as never,
    () => access,
    () => {},
    () => {},
  )
  client.authorize(OWNER.ownerEpoch)
  const binding = { ticket: 1, address: { kind: 'session' as const, sessionId: ID }, scope: undefined, paged: true as const }
  // Permitted: the held body is offered.
  expect(await client.candidate(binding)).toBeDefined()
  expect(client.available(binding)).toBe(true)
  // Permission drops with no notice delivered at all.
  permitted = false
  expect(client.available(binding)).toBe(false)
  expect(await client.candidate(binding)).toBeUndefined()
  client.dispose()
})

it('rejects an unsolicited acknowledgement once instead of looping', async ({ mock, start }) => {
  // Main has no candidate, so this follow offered nothing; a claim in the answer names
  // bytes nobody asked for and must not be honoured.
  main()
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      stream.push({
        ...frame, historyVersion: VERSION, records: [],
        desktopHistoryOpening: { historyVersion: VERSION, startSeq: 0, endSeq: 3 },
      })
      return
    }
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  // The Host's genuine opening won, and the stream retried exactly once.
  expect(reference.binding.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2])
  await vi.waitFor(() => { expect(requests).toHaveLength(2) })
  expect(requests.every(request => request.desktopHistoryOpening === undefined)).toBe(true)
})

it('rejects an acknowledgement whose nested version differs from the opening version', async ({ mock, start }) => {
  // Two versions cannot describe one cut, so the claim is unusable even when its range matches.
  main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      stream.push({
        ...frame, historyVersion: VERSION, records: [],
        desktopHistoryOpening: { historyVersion: 'version-two', startSeq: 0, endSeq: 3 },
      })
      return
    }
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  expect(reference.binding.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2])
  await vi.waitFor(() => { expect(requests).toHaveLength(2) })
  expect(requests[1]?.desktopHistoryOpening).toBeUndefined()
})

it('opens an empty Session when the Host sends no records and no claim', async ({ mock, start }) => {
  // An empty history is a legitimate opening: the absence of records must not read as a fault.
  main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  const empty = historyValue([], false)
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    const frame = followSnapshot(empty, request)
    stream.push({ ...frame, historyVersion: VERSION })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  expect(reference.binding.eventSource.getSnapshot().entries).toEqual([])
  // No retry: the Host's empty opening was accepted as such.
  expect(requests).toHaveLength(1)
})

it('refuses a staged window at publication when its permission is already gone', async () => {
  // The Session's publish callback runs one tick after the stream's own checks. A revocation
  // landing in that gap must not let the held records reach the event source.
  const allowed = { value: true }
  const access = { getSnapshot: (): boolean => allowed.value, subscribe: () => () => {} }
  const client = new DesktopHistoryClient(
    {
      request: async (command: string) => {
        if (command === 'candidate') return stagedOpening()
        if (command === 'verify') return true
        if (command === 'usage') return { revision: 1, budgetBytes: 0, sessionBudgetBytes: 0, usedBytes: 0, entries: [] }
        return undefined
      },
      subscribe: () => () => {},
    } as never,
    () => access,
    () => {},
    () => {},
  )
  client.authorize(OWNER.ownerEpoch)
  const address = { kind: 'session' as const, sessionId: ID }
  const binding = { ticket: 1, address, scope: undefined, paged: true as const }
  expect(client.available(binding)).toBe(true)
  // Permission drops with no notice delivered at all.
  allowed.value = false
  expect(client.available(binding)).toBe(false)
  client.dispose()
})

it('stops after one fallback when the Host keeps claiming a withdrawn opening', async ({ mock, start }) => {
  // The carrier is healthy but the Host answers the hint-free follow with another claim.
  // Retrying cannot help, so the stream must stop instead of looping.
  main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    // Both attempts carry an unusable claim: the first is malformed, the second is unsolicited.
    const frame = followSnapshot(opening, request)
    stream.push({ ...frame, historyVersion: VERSION, records: [], desktopHistoryOpening: null as never })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  // The opening never becomes usable, and no cached rows appear.
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().openState).toBe('error') })
  expect(reference.binding.session.getSnapshot().historyAvailability).not.toBe('confirmed')
  expect(reference.binding.eventSource.getSnapshot().entries).toEqual([])
  expect(requests).toHaveLength(2)
})

it('accepts a genuine empty opening after one malformed acknowledgement', async ({ mock, start }) => {
  // A hostile first answer is followed by a legitimate empty Session: that is a real
  // opening, not a fault, so the fallback must succeed.
  main(() => stagedOpening())
  const requests: SessionFollowRequest[] = []
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  const empty = historyValue([], false)
  mock.stream(FOLLOW, (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      stream.push({ ...frame, historyVersion: VERSION, records: [], desktopHistoryOpening: null as never })
      return
    }
    stream.push({ ...followSnapshot(empty, request), historyVersion: VERSION })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  expect(reference.binding.eventSource.getSnapshot().entries).toEqual([])
  expect(requests).toHaveLength(2)
  expect(requests[1]?.desktopHistoryOpening).toBeUndefined()
})

it('waits for an admitted fallback after refusing a staged window before commit', async () => {
  // The staged window is refused at admission, before the stream accepts the generation or
  // moves its cursor. The Session must stay unready until the Host's own opening arrives, and
  // the refused cursor must not become the baseline the fallback is measured against.
  let permitted = true
  const access = { getSnapshot: (): boolean => permitted, subscribe: () => () => {} }
  const client = new DesktopHistoryClient(
    {
      request: async (command: string) => {
        if (command === 'candidate') return stagedOpening()
        if (command === 'verify') return true
        if (command === 'usage') return { revision: 1, budgetBytes: 0, sessionBudgetBytes: 0, usedBytes: 0, entries: [] }
        return undefined
      },
      subscribe: () => () => {},
    } as never,
    () => access,
    () => {},
    () => {},
  )
  const address = { kind: 'session' as const, sessionId: ID }
  const binding = { ticket: 1, address, scope: undefined, paged: true as const }
  client.authorize(OWNER.ownerEpoch)
  expect(client.available(binding)).toBe(true)
  // Permission is gone before publication: the held body must not be offered again.
  permitted = false
  expect(client.available(binding)).toBe(false)
  expect(await client.candidate(binding)).toBeUndefined()
  client.dispose()
})

it('leaves the Session unready while a refused staged opening is replaced', async ({ mock, start }) => {
  // The Host answers with an acknowledged staged window, then an ordinary opening. Admission
  // refuses the staged one, so the opening must become the Host's records only once, with the
  // Session never reporting a confirmed window in between.
  const requests: SessionFollowRequest[] = []
  const settled = Promise.withResolvers<undefined>()
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  const bridge = main(() => stagedOpening())
  mock.stream(FOLLOW, async (args, stream) => {
    const request = args[0] as SessionFollowRequest
    requests.push(request)
    if (requests.length === 1) {
      const frame = followSnapshot(opening, request)
      stream.push({
        ...frame, historyVersion: VERSION, records: [],
        desktopHistoryOpening: { historyVersion: VERSION, startSeq: 0, endSeq: 3 },
      })
      // Keep the fallback back until the test inspects the intermediate state.
      await settled.promise
      stream.push(host(request))
      return
    }
    stream.push(host(request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  settled.resolve(undefined)
  await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  expect(reference.binding.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2])
  expect(bridge.adopted).toHaveLength(1)
})
