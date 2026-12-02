/** Warm Desktop openings replace a follow body only when the Host acknowledged that exact range. */
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { afterEach, expect, vi } from 'vitest'
import type {
  DesktopHistoryCommands, DesktopHistoryOpening, DesktopHistoryStagedOpening,
} from '../src/desktop-history-cache.ts'
import type { SessionFollowFrame, SessionFollowRequest } from '../src/types.ts'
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
