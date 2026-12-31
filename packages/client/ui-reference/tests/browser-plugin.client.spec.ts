/**
 * Web reference source coverage: Remote-backed file/session discovery,
 * deterministic ordering and labels, quoted-path suppression, pick projections, codec
 * round-trip, and registration lifecycle.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembly.ts'
import {
  FileReference, FolderReference, type FileReferenceInjected, type PathPresenceInjected,
} from '../src/client/FileReference.tsx'
import type { PathStat } from '../src/client/path-presence.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, TestSessions, TestWorkspaces } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionFixture } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  CandidateRequest, ClientSessionContext, InputTriggerCandidate, InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import type { SessionReferenceMentionCandidate } from '@deepseek-ai/dsh-session-reference/types'
import { apply, inject } from '../src/client/index.ts'
import { formatSessionIdentityMention, formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference/grammar'
import { formatSessionTarget } from '../src/client/session-target.ts'
import { apply as nodeApply } from '../src/index.ts'

const sid = (value: string): SessionId => value as SessionId
const session: ClientSessionContext = { sessionId: sid('target') }
/** The target session's own workspace: candidates in it are the `sameWorkspace` rows. */
const HOME = '/Users/dev'
const CREATED_AT = 1_700_000_000_000
/** Three days after every fixture's createdAt, so age copy is one fixed bucket. */
const NOW = CREATED_AT + 3 * 86_400_000
/** The Host session list dates a row; only a session missing from it falls back to createdAt. */
const UPDATED_AT = NOW - 3_600_000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => { vi.useRealTimers() })

type RemoteEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; details: object } }

type RemoteLookup<T> = (
  agentId: SessionId,
  query: string,
  signal?: AbortSignal,
) => Promise<RemoteEnvelope<T[]>>

function request(
  query: string,
  options: { quoted?: boolean; signal?: AbortSignal } = {},
): CandidateRequest {
  return {
    query,
    quoted: options.quoted ?? false,
    position: 'inline',
    drilled: false,
    signal: options.signal ?? new AbortController().signal,
  }
}

function TextSlotDeclaration(
  _props: PropsRenderSlots<'conversation.user.text.node' | 'conversation.input.overlay' | 'shell.overlay'>,
): null {
  return null
}

async function installTextSlots(ctx: Context, sessions: TestSessions): Promise<void> {
  new UiConversation(ctx, sessions)
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.user.text.node': { kind: 'keyed', scope: 'session' },
      'conversation.input.overlay': { kind: 'list', scope: 'session' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  }, TextSlotDeclaration)
}

async function bench(
  files: RemoteLookup<FileReferenceCandidate> = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: [
      { path: 'src', kind: 'directory' as const },
      { path: 'docs/a b.md', kind: 'file' as const },
    ],
  })),
  sessions: RemoteLookup<SessionReferenceMentionCandidate> = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: [{
      sessionId: sid('source'),
      label: 'Research',
      cwd: `${HOME}/project`,
      sameWorkspace: false,
      createdAt: CREATED_AT,
      mention: '@[Research](dsh-session:InNvdXJjZSI)',
    }],
  })),
  listed: Record<string, NonNullable<SessionFixture['summary']>> = {},
  opening: Pick<SessionFixture, 'initialOpen' | 'snapshot'> = {},
  stat: PathStat = vi.fn<PathStat>(() => new Promise(() => {})),
) {
  const ctx = new Context()
  const workspaces = new TestWorkspaces(async (action) => { await action() })
  ctx.provide('workspaces', workspaces)
  ctx.provide('sidebarRight', { openResource: vi.fn() })
  let source: InputTriggerSource | undefined
  ctx.provide('inputTriggers', {
    registerSource(candidate: InputTriggerSource) {
      source = candidate
      return () => { source = undefined }
    },
  })
  class RemoteService extends Service {
    readonly $host = { home: HOME, isLoopback: true }

    constructor(serviceCtx: Context) {
      super(serviceCtx, 'remote')
    }
  }
  new RemoteService(ctx)
  ctx.provide('remote.fileReferences', { list: files })
  ctx.provide('remote.sessionReferenceResolver', { candidates: sessions })
  ctx.provide('remote.workspaceFiles', { stat })
  ctx.provide('locale', new LocaleRuntime(ctx))
  const sessionStore = new TestSessions(async (action) => { await action() }, ctx)
  onTestFinished(async () => {
    await sessionStore.disposeScopes()
    await ctx.fiber.dispose()
  })
  ctx.provide('sessions', sessionStore)
  const summary = listed[session.sessionId]
  await sessionStore.add({ id: session.sessionId, ...opening, ...summary === undefined ? {} : { summary } })
  for (const [id, summary] of Object.entries(listed)) {
    if (id !== session.sessionId) await sessionStore.add({ id, summary })
  }
  await installTextSlots(ctx, sessionStore)
  const owner = sessionStore.retainFor(ctx, session.sessionId)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  if (source === undefined) throw new Error('reference source was not registered')
  return { ctx, fiber, source, sessions: sessionStore, workspaces, owner }
}

/** The Session-bound presence face a file or folder text node entry injects. */
function injectedPresence(ctx: Context, key: 'file' | 'folder'): (id: SessionId) => PathPresenceInjected {
  const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === key)!
  return entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => PathPresenceInjected)
}

interface CandidateDescriptionRequest {
  readonly origin?: string
  readonly parentTitle?: string
}

interface CandidateDescriptionResult {
  readonly label: string
  readonly detail?: string
}

type CandidateDescriptionListener = (request: CandidateDescriptionRequest) => CandidateDescriptionResult | undefined

function registerCandidateDescription(ctx: Context, listener: CandidateDescriptionListener): () => void {
  // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply supplies the original ctx receiver.
  const dispose: unknown = Reflect.apply(ctx.on, ctx, ['reference/candidate-description', listener])
  if (typeof dispose !== 'function') throw new Error('candidate description registration did not return a disposer')
  return () => { Reflect.apply(dispose, ctx, []) }
}

describe('session mention discovery', () => {
  const title = 'DSH 修改协调者'
  const cwd = '/work/common-project'
  const children = Array.from({ length: 20 }, (_, index) => ({
    mode: 'continuable' as const, id: sid(`child-${index}`), createdAt: CREATED_AT + index,
    name: `reviewer-${index}`, label: `验证历史窗口恢复 ${index}`,
  }))
  const childSummary = { displayTitle: title, title, cwd, origin: 'subagent' as const, parentId: session.sessionId }
  const catalog = {
    target: { displayTitle: title, title, cwd, projectionValues: { subagentCatalog: children } },
    ...Object.fromEntries(children.map(({ id, createdAt }) => [id, { ...childSummary, updatedAt: createdAt }])),
  }
  const noFiles = () => Promise.resolve({ ok: true as const, value: [] })
  const candidate = (sessionId: SessionId, displayTitle: string, label = displayTitle): SessionReferenceMentionCandidate => ({
    sessionId, label, displayTitle, createdAt: CREATED_AT, cwd, sameWorkspace: true,
    mention: formatSessionReferenceMention({ label: displayTitle, sessionId }),
  })
  const pick = (source: InputTriggerSource, item: InputTriggerCandidate) => source.onPick({
    candidate: item, session, action: 'pick', position: 'inline', via: 'menu', span: { start: 0, end: 1, draftRev: 0 },
  })

  it.each([false, true])('injects side chat descriptions without changing the selected mention, doubleAt=%s', async (doubleAt) => {
    const items = ['ordinary', 'branch', 'orphan'].map(id => candidate(sid(id), 'Research'))
    const shared = { title: 'Research', displayTitle: 'Research', cwd }
    const { ctx, source } = await bench(noFiles, async () => ({ ok: true, value: items }), {
      target: { title: 'Project notes' },
      ordinary: shared,
      branch: { ...shared, origin: 'side', parentId: session.sessionId },
      orphan: { ...shared, origin: 'side', parentId: sid('missing') },
    })
    const requests: CandidateDescriptionRequest[] = []
    const dispose = registerCandidateDescription(ctx, (request) => {
      requests.push(request)
      if (request.origin !== 'side') return undefined
      return request.parentTitle === undefined
        ? { label: 'Injected side' }
        : { label: 'Injected side', detail: `Injected parent: ${request.parentTitle}` }
    })
    const rows = await source.candidates(session, { ...request('Research'), doubleAt })
    const branch = rows.find(row => row.id === 'session:branch')!
    const ordinary = rows.find(row => row.id === 'session:ordinary')!
    const orphan = rows.find(row => row.id === 'session:orphan')!
    expect(branch.description).toContain('Injected side · branch · Injected parent: Project notes')
    expect(branch.name).toBe('Research')
    expect(ordinary.description).toMatch(/^ordinary · /u)
    expect(ordinary.description).not.toContain('Injected side')
    expect(orphan.description).toMatch(/^Injected side · orphan · /u)
    expect(orphan.description).not.toContain('Injected parent')
    expect(requests.some(request => request.origin === 'side' && request.parentTitle === 'Project notes')).toBe(true)
    expect(requests.some(request => request.origin === 'side' && request.parentTitle === undefined)).toBe(true)
    expect(requests.some(request => request.origin === undefined)).toBe(true)
    for (const request of requests) {
      expect(Object.keys(request).every(key => key === 'origin' || key === 'parentTitle')).toBe(true)
    }
    const ref = doubleAt ? '@[Research](dsh-session:ImJyYW5jaCI)' : '@[Research](dsh-session-id:ImJyYW5jaCI)'
    expect(pick(source, branch)).toMatchObject({ insert: { label: 'Research', ref, clipboardText: ref } })
    dispose()
  })

  it.each([false, true])('leaves side chats unmarked and omits parent titles when no description is claimed, doubleAt=%s', async (doubleAt) => {
    const items = ['ordinary', 'branch', 'orphan'].map(id => candidate(sid(id), 'Research'))
    const shared = { title: 'Research', displayTitle: 'Research', cwd }
    const { ctx, source } = await bench(noFiles, async () => ({ ok: true, value: items }), {
      target: { title: 'Project notes' },
      ordinary: shared,
      branch: { ...shared, origin: 'side', parentId: session.sessionId },
      orphan: { ...shared, origin: 'side', parentId: sid('missing') },
    })
    const expectFallback = (rows: readonly InputTriggerCandidate[]) => {
      const branch = rows.find(row => row.id === 'session:branch')!
      const ordinary = rows.find(row => row.id === 'session:ordinary')!
      const orphan = rows.find(row => row.id === 'session:orphan')!
      expect(branch.description).toMatch(/^branch · /u)
      expect(branch.description).not.toContain('Side chat')
      expect(branch.description).not.toContain('Project notes')
      expect(branch.name).toBe('Research')
      expect(ordinary.description).toMatch(/^ordinary · /u)
      expect(ordinary.description).not.toContain('Side chat')
      expect(orphan.description).toMatch(/^orphan · /u)
      expect(orphan.description).not.toContain('Side chat')
      expect(orphan.description).not.toContain('Project notes')
    }
    const rows = await source.candidates(session, { ...request('Research'), doubleAt })
    expectFallback(rows)
    const branch = rows.find(row => row.id === 'session:branch')!
    const ref = doubleAt ? '@[Research](dsh-session:ImJyYW5jaCI)' : '@[Research](dsh-session-id:ImJyYW5jaCI)'
    expect(pick(source, branch)).toMatchObject({ insert: { label: 'Research', ref, clipboardText: ref } })

    const requests: CandidateDescriptionRequest[] = []
    const dispose = registerCandidateDescription(ctx, (request) => {
      requests.push(request)
      return undefined
    })
    expectFallback(await source.candidates(session, { ...request('Research'), doubleAt }))
    expect(requests.some(request => request.origin === 'side')).toBe(true)
    dispose()
  })

  it('places the injected side label between Host and duplicate suffix and detail after the disabled hint', async () => {
    const remoteSide = sid('zr~01234567~side')
    const remotePeer = sid('zr~01234567~peer')
    const remoteParent = sid('zr~01234567~parent')
    const shared = { title: 'Research', displayTitle: 'Research', cwd }
    const { ctx, source } = await bench(noFiles, async () => ({
      ok: true,
      value: [candidate(remoteSide, 'Research'), candidate(remotePeer, 'Research')],
    }), {
      target: { title: 'Project notes' },
      [remoteParent]: { displayTitle: 'Remote parent', title: 'Remote parent', cwd },
      [remoteSide]: { ...shared, origin: 'side', parentId: remoteParent },
      [remotePeer]: shared,
    })
    ctx.provide('zenSessionTargets', {
      locate: () => undefined,
      hostLabel: () => 'CDev-A',
      refresh: () => Promise.resolve(),
    })
    const requests: CandidateDescriptionRequest[] = []
    const dispose = registerCandidateDescription(ctx, (request) => {
      requests.push(request)
      return request.origin === 'side' ? { label: 'Injected side', detail: 'Injected parent' } : undefined
    })
    const rows = await source.candidates(session, { ...request('Research'), doubleAt: true })
    const side = rows.find(row => row.id === `session:${remoteSide}`)!
    const suffix = remoteSide.slice(-8)
    expect(side.name).toBe('Research')
    const description = side.description
    expect(description).toBeTypeOf('string')
    if (description === undefined) throw new Error('expected injected side description')
    expect(description).toContain(`CDev-A · Injected side · ${suffix}`)
    const hostIndex = description.indexOf('CDev-A')
    const labelIndex = description.indexOf('Injected side')
    const suffixIndex = description.indexOf(suffix)
    const noContextIndex = description.indexOf('No cross-host context')
    const detailIndex = description.indexOf('Injected parent')
    expect(hostIndex).toBeGreaterThanOrEqual(0)
    expect(labelIndex).toBeGreaterThan(hostIndex)
    expect(suffixIndex).toBeGreaterThan(labelIndex)
    expect(noContextIndex).toBeGreaterThan(suffixIndex)
    expect(detailIndex).toBeGreaterThan(noContextIndex)
    expect(requests.some(request => request.origin === 'side' && request.parentTitle === 'Remote parent')).toBe(true)
    dispose()
  })

  it('publishes twenty distinct tasks on the first keystroke and keeps the same names after a legacy Host reply', async () => {
    const native = Promise.withResolvers<RemoteEnvelope<SessionReferenceMentionCandidate[]>>()
    const { source } = await bench(noFiles, () => native.promise, catalog)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const pending = source.candidates(session, { ...request(''), publish })
    const first = publish.mock.calls[0]?.[0]
    native.resolve({ ok: true, value: children.map(child => candidate(child.id, child.label, title)) })
    const final = await pending
    const expected = new Map(children.map(child => [`session:${child.id}`, `${child.label} · ${child.name}`]))
    const names = (items: readonly InputTriggerCandidate[]) => new Map(items.map(row => [row.id, row.name]))
    expect(first).toHaveLength(20)
    expect.soft(names(first!)).toEqual(expected)
    expect.soft(names(final)).toEqual(expected)
    for (const items of [first!, final]) {
      const item = items.find(row => row.id === 'session:child-19')!
      expect(item.section).toBe('Subagents')
      expect(pick(source, item)).toHaveProperty('insert.ref', expect.stringContaining('(dsh-session-id:ImNoaWxkLTE5Ig)'))
    }
  })

  it.each(['DSH 修改协调者', 'xietiao', 'common-project'])('rejects inherited matches for %s in the catalog and legacy Host reply', async (query) => {
    const { source } = await bench(noFiles, async () => ({ ok: true, value: [candidate(sid('child-19'), '验证历史窗口恢复 19', title)] }), catalog)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request(query), publish })
    expect.soft(publish.mock.calls[0]?.[0]).toEqual([])
    expect.soft(final).toEqual([])
  })

  it.each(['REVIEWER-19', '窗口恢复 19', 'CHILD-19'])('finds %s while the native lookup is unavailable', async (query) => {
    const { source } = await bench(noFiles, () => Promise.reject(new Error('disconnected')), catalog)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request(query), publish })
    const expected = [{ id: 'session:child-19', name: '验证历史窗口恢复 19 · reviewer-19' }]
    expect.soft(publish.mock.calls[0]?.[0]).toMatchObject(expected)
    expect.soft(final).toMatchObject(expected)
  })

  it('keeps pinyin multi-word lookup disabled without a reference policy', async () => {
    const { source } = await bench(noFiles, () => Promise.reject(new Error('disconnected')), catalog)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request('chuangkou 19'), publish })
    expect(publish.mock.calls[0]?.[0]).toEqual([])
    expect(final).toEqual([])
  })

  it('preserves fuzzy title and multi-term matches from the catalog through the Host reply', async () => {
    const child = { ...children[0]!, label: 'Compile report', name: 'Café' }
    const { source } = await bench(noFiles, async () => ({ ok: true, value: [candidate(child.id, child.label, title)] }), {
      target: { projectionValues: { subagentCatalog: [child] } }, [child.id]: childSummary,
    })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request('ＣＭＰ cafe'), publish })
    const expected = [{ id: `session:${child.id}`, name: 'Compile report · Café' }]
    expect(publish.mock.calls[0]?.[0]).toMatchObject(expected)
    expect(final).toMatchObject(expected)
  })

  it('honors an authoritative empty response even when the local catalog matched a name', async () => {
    const { source } = await bench(noFiles, noFiles, catalog)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    expect(await source.candidates(session, { ...request('reviewer-19'), publish })).toEqual([])
    expect(publish.mock.calls[0]?.[0]).toMatchObject([{ id: 'session:child-19' }])
  })

  it.each(['remote-access/denied', 'unshared', 'not-shared'])('withdraws cached same-Host choices after %s', async (code) => {
    const remote = { sessionId: sid('zr~01234567~parent') }
    const id = sid('zr~01234567~child')
    const ordinary = sid('zr~01234567~ordinary')
    const child = { id, createdAt: CREATED_AT, mode: 'one-shot' as const, label: '验证权限' }
    const denial = code === 'remote-access/denied'
      ? new RemoteError('remote-access/denied', 'denied', { action: 'sessionReferenceResolver/candidates', reason: 'no-allow' })
      : { code, message: 'sharing was withdrawn', details: {} }
    const { source, ctx, sessions } = await bench(noFiles, async () => ({ ok: false, error: denial }), {
      [remote.sessionId]: { projectionValues: { subagentCatalog: [child] } },
      [id]: { ...childSummary, parentId: remote.sessionId }, [ordinary]: { displayTitle: 'Research', title: 'Research' },
    })
    sessions.retainFor(ctx, remote.sessionId)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(remote, { ...request(''), publish })
    const sameHost = (items: readonly InputTriggerCandidate[]) => items.filter(item => item.id?.startsWith('session:zr~01234567~'))
    expect(sameHost(publish.mock.calls[0]![0]).map(row => row.id)).toEqual([`session:${id}`, `session:${ordinary}`])
    expect.soft(sameHost(publish.mock.lastCall![0])).toEqual([])
    expect.soft(sameHost(final)).toEqual([])
  })

  it('uses only the available task, name or exact child ID when metadata is missing', async () => {
    const task = { id: sid('task'), createdAt: CREATED_AT, mode: 'one-shot' as const, label: '只读审查' }
    const named = { id: sid('named'), createdAt: CREATED_AT, mode: 'continuable' as const, label: '  ', name: 'builder' }
    const { source } = await bench(noFiles, async () => ({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) }), {
      target: { projectionValues: { subagentCatalog: [task, named] } },
      task: childSummary, named: childSummary, unknown: childSummary,
    })
    expect((await source.candidates(session, request(''))).map(item => item.name).sort()).toEqual(['builder', 'unknown', '只读审查'])
  })

  it('displays a name-only child once when the Host has already formatted its name', async () => {
    const child = { id: sid('named'), createdAt: CREATED_AT, mode: 'continuable' as const, label: '', name: 'builder' }
    const native = candidate(child.id, child.name, title)
    const { source } = await bench(noFiles, async () => ({ ok: true, value: [native] }), {
      target: { projectionValues: { subagentCatalog: [child] } }, named: childSummary,
    })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request('builder'), publish })
    const expected = [{ name: 'builder', id: 'session:named' }]
    expect(publish.mock.calls[0]?.[0]).toMatchObject(expected)
    expect(final).toMatchObject(expected)
    expect(pick(source, final[0]!)).toMatchObject({ insert: { ref: formatSessionIdentityMention({ sessionId: child.id, label: child.name }), label: 'builder' } })
  })

  it('deduplicates exact IDs without merging equally named children or accepting a different parent or Host', async () => {
    const label = '验证权限'
    const first = candidate(sid('first'), label)
    const second = candidate(sid('second'), label)
    const other = candidate(sid('other'), label)
    const remote = candidate(sid('zr~abcdef01~other'), label)
    const archived = candidate(sid('archived'), label)
    const native = [first, first, second, other, remote, archived]
    const { source, workspaces } = await bench(noFiles, async () => ({ ok: true, value: native }), {
      target: { projectionValues: { subagentCatalog: [first, second, archived].map(row => ({
        id: row.sessionId, mode: 'one-shot' as const, label, createdAt: row.createdAt,
      })) } },
      first: childSummary, second: childSummary, archived: childSummary,
      other: { ...childSummary, parentId: sid('other-parent') }, [remote.sessionId]: childSummary,
    })
    await workspaces.update((draft) => { draft.archivedSessionIds = [archived.sessionId] })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request(''), publish })
    expect.soft(publish.mock.calls[0]?.[0].map(item => item.id).sort()).toEqual(['session:first', 'session:second'])
    expect.soft(final.map(item => item.id).sort()).toEqual(['session:first', 'session:second'])
    for (const child of [first, second]) {
      const item = final.find(row => row.id === `session:${child.sessionId}`)!
      expect(pick(source, item)).toMatchObject({ insert: { ref: formatSessionIdentityMention(child), label } })
    }
  })

  it('matches a remote composer’s child by its full virtual ID when another Host has the same local ID', async () => {
    const remote = { sessionId: sid('zr~01234567~parent') }
    const id = sid('zr~01234567~worker')
    const wrong = sid('zr~89abcdef~worker')
    const child = { id, createdAt: CREATED_AT, mode: 'continuable' as const, label: '核查历史', name: 'auditor' }
    const native = [candidate(id, child.label, title), candidate(wrong, child.label, title), candidate(sid('zr~01234567~unlisted'), child.label)]
    const { source, ctx, sessions } = await bench(noFiles, async () => ({ ok: true, value: native }), {
      [remote.sessionId]: { projectionValues: { subagentCatalog: [child] } },
      [id]: { ...childSummary, parentId: remote.sessionId },
      [wrong]: { ...childSummary, parentId: sid('zr~89abcdef~parent') },
    })
    sessions.retainFor(ctx, remote.sessionId)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(remote, { ...request('核查历史'), publish })
    const expected = [{ id: `session:${id}`, name: '核查历史 · auditor', section: 'Subagents' }]
    expect.soft(publish.mock.calls[0]?.[0]).toMatchObject(expected)
    expect.soft(final).toMatchObject(expected)
    expect(await source.candidates(remote, request('lishi'))).toEqual([])
    const label = '核查历史 · auditor'
    const identity = formatSessionIdentityMention({ sessionId: id, label })
    const context = formatSessionReferenceMention({ sessionId: id, label })
    const [snapshot] = await source.candidates(remote, {
      ...request('核查历史'),
      referenceScope: 'sessions',
      doubleAt: true,
    })
    for (const [item, ref] of [[final[0]!, identity], [snapshot!, context]] as const) {
      expect(source.onPick({
        session: remote, candidate: item, action: 'pick', position: 'inline', via: 'menu', span: { start: 0, end: 1, draftRev: 0 },
      })).toMatchObject({ insert: { ref, label, clipboardText: ref, appearance: 'session' } })
    }
  })

  it('matches local and peer titles across publications and picks the original Session addresses', async () => {
    const local = candidate(sid('local'), title)
    const archived = candidate(sid('archived'), title)
    const remote = sid('zr~01234567~peer')
    const address = 'zr~89abcdef~peer'
    const summary = { title, displayTitle: title, cwd, updatedAt: UPDATED_AT }
    const unrelated = { ...candidate(sid('other'), '其他事项'), cwd: '/work/协调者' }
    const { source, ctx, workspaces } = await bench(noFiles, async () => ({ ok: true, value: [unrelated, archived, local] }), {
      local: summary, archived: summary, [remote]: summary,
      omitted: { displayTitle: '仅在缓存中', title: '仅在缓存中' },
      other: { displayTitle: unrelated.label, title: unrelated.label, cwd: unrelated.cwd },
      'zr~87654321~other': { displayTitle: '其他事项', title: '其他事项' },
    })
    await workspaces.update((draft) => { draft.archivedSessionIds = [archived.sessionId] })
    const locate = vi.fn(() => address)
    ctx.provide('zenSessionTargets', { locate, hostLabel: () => '协调者', refresh: () => Promise.resolve() })
    const expected = [{ id: 'session:local', name: title }, { id: `session:${remote}`, name: title }]
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request(title), publish })
    expect(publish.mock.calls.length).toBeGreaterThan(1)
    for (const [items] of publish.mock.calls) expect(items).toMatchObject(expected)
    expect(final).toMatchObject(expected)
    expect(pick(source, final[0]!)).toMatchObject({ insert: { label: title, ref: formatSessionIdentityMention(local) } })
    const text = `@${title} [DSH session target: ${address}]`
    expect(pick(source, final[1]!)).toMatchObject({ insert: { label: title, ref: text, clipboardText: text } })
    expect(locate).toHaveBeenCalledWith(session.sessionId, remote)
    expect(await source.candidates(session, request('xietiao'))).toEqual([])
    expect(await source.candidates(session, request('ietiao'))).toEqual([])
    expect(await source.candidates(session, request('xiediao'))).toEqual([])
  })

  it('queries only the chosen domain and keeps the original file query', async () => {
    const files = vi.fn(noFiles)
    const lookup = vi.fn(noFiles)
    const { source, ctx } = await bench(files, lookup)
    const refresh = vi.fn(async () => {})
    ctx.provide('zenSessionTargets', { locate: () => undefined, hostLabel: () => 'Peer', refresh })
    await source.candidates(session, { ...request('a  b'), referenceScope: 'files' })
    expect(files).toHaveBeenCalledWith(session.sessionId, 'a  b', expect.anything())
    expect(lookup).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await source.candidates(session, { ...request(' DSH   agent  '), referenceScope: 'sessions' })
    expect(files).toHaveBeenCalledOnce()
    expect(lookup).toHaveBeenCalledExactlyOnceWith(session.sessionId, 'DSH agent', expect.anything())
    expect(source.header?.(session, { query: 'a/b', drilled: true, referenceScope: 'sessions' })).toBeUndefined()
  })

  it('ranks matching titles across hosts and distinguishes equally named sessions without changing their mentions', async () => {
    const peer = sid('zr~01234567~peer')
    const native = [
      candidate(sid('reverse'), 'Agent DSH'), candidate(sid('ordered'), 'DSH Core Agent'),
      candidate(sid('phrase'), 'One DSH Agent'), candidate(sid('prefix'), 'DSH Agent Setup'),
      candidate(sid('older'), 'DSH Agent'), candidate(sid('newer'), 'DSH Agent'),
    ]
    const { source } = await bench(noFiles, async () => ({ ok: true, value: native }), {
      ...Object.fromEntries(native.map(item => [item.sessionId, { displayTitle: item.label, title: item.label, updatedAt: CREATED_AT }])),
      newer: { displayTitle: 'DSH Agent', title: 'DSH Agent', updatedAt: UPDATED_AT },
      [peer]: { displayTitle: 'DSH Agent', title: 'DSH Agent', updatedAt: NOW },
    })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request('dsh   AGENT '), referenceScope: 'sessions', publish })
    const ids = [peer, 'newer', 'older', 'prefix', 'phrase', 'ordered', 'reverse'].map(id => `session:${id}`)
    for (const items of [publish.mock.calls[0]![0], final]) expect(items.map(row => row.id)).toEqual(ids)
    expect(final[1]?.description).toContain('newer')
    expect(final[2]?.description).toContain('older')
    expect(pick(source, final[1]!)).toMatchObject({ insert: { label: 'DSH Agent', ref: formatSessionIdentityMention(native[5]!) } })
    const compact = await source.candidates(session, request('shagent'))
    expect(compact.map(row => row.id).sort()).toEqual(ids.slice(0, 5).sort())
  })

  it('matches literal compact spellings across Hosts and keeps pinyin queries disabled', async () => {
    const local = candidate(sid('local'), '排查 Mac 休眠后 DSH 会话重连异常')
    const peer = sid('zr~01234567~older')
    const { source } = await bench(noFiles, async () => ({ ok: true, value: [local] }), {
      [peer]: { displayTitle: '休眠异常', title: '休眠异常', updatedAt: CREATED_AT },
      'zr~01234567~delivery': { displayTitle: 'DSH 交付', title: 'DSH 交付' },
      'zr~01234567~tab': { displayTitle: 'fix tab issue', title: 'fix tab issue' },
    })
    const search = async (query: string) => (await source.candidates(session, { ...request(query), referenceScope: 'sessions' })).map(row => row.id)
    expect(await search('xiumianyich')).toEqual([])
    expect(await search('dsh交付')).toEqual(['session:zr~01234567~delivery'])
    expect(await search('dshjiaofu')).toEqual([])
    expect(await search('fixtabiss')).toEqual(['session:zr~01234567~tab'])
    expect(await search('xmyc')).toEqual([])
  })

  it('searches the full peer catalog before truncation and matches literal titles without pinyin', async () => {
    const first = candidate(sid('first'), title)
    const second = candidate(sid('second'), 'xietiao')
    const peer = sid('zr~01234567~older')
    const newer = Array.from({ length: 50 }, (_, index) => [
      `zr~01234567~row-${index}`, { displayTitle: 'Unrelated', title: 'Unrelated', updatedAt: UPDATED_AT },
    ] as const)
    const { source } = await bench(noFiles, async () => ({ ok: true, value: [first, second] }), {
      ...Object.fromEntries(newer), [peer]: { displayTitle: title, title, updatedAt: CREATED_AT },
    })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request('xietiao'), publish })
    expect(publish.mock.calls[0]?.[0]).toEqual([])
    expect(final.map(row => row.id)).toEqual(['session:second'])
  })

  it('keeps untitled local and peer directory labels searchable only by their original text', async () => {
    const peer = sid('zr~01234567~peer')
    const summary = { displayTitle: '协调者', cwd: '/work/协调者', updatedAt: UPDATED_AT }
    const { source } = await bench(noFiles, () => Promise.reject(new Error('offline')), {
      local: summary, [peer]: summary, untitled: { displayTitle: '  ', title: '  ' },
    })
    for (const query of ['xietiao', 'xtz']) {
      const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
      expect(await source.candidates(session, { ...request(query), publish })).toEqual([])
      expect(publish.mock.calls[0]?.[0]).toEqual([])
    }
    expect(await source.candidates(session, request('协调'))).toMatchObject([
      { id: 'session:local', name: '协调者' }, { id: `session:${peer}`, name: '协调者' },
    ])
    expect(await source.candidates(session, request('untitled'))).toMatchObject([{ name: 'untitled' }])
  })

  it('keeps Host cwd hits for a path query without searching peer rows when file lookup rejects', async () => {
    const native = candidate(sid('local'), title)
    const { source } = await bench(() => Promise.reject(new Error('offline')), async () => ({ ok: true, value: [native] }), {
      'zr~01234567~peer': { displayTitle: title, title, cwd },
    })
    const final = await source.candidates(session, request('/work/common'))
    expect(final).toMatchObject([{ id: 'session:local', name: title }])
    expect(pick(source, final[0]!)).toMatchObject({ insert: { ref: formatSessionIdentityMention(native) } })
  })

  it('filters ordinary Host candidates by title for a query', async () => {
    const matching = candidate(sid('matching'), '协调任务')
    const unrelated = candidate(sid('unrelated'), '无关任务')
    const { source } = await bench(noFiles, async () => ({ ok: true, value: [matching, unrelated] }), {
      matching: { displayTitle: matching.label, title: matching.label },
      unrelated: { displayTitle: unrelated.label, title: unrelated.label },
    })
    const candidates = await source.candidates(session, request('协调'))
    expect(candidates.map(item => item.id)).toEqual(['session:matching'])
  })

  it('matches ordinary Sessions by case-insensitive title, id, cwd and an external Host name', async () => {
    const remote = sid('zr~01234567~pinned')
    const archived = sid('zr~01234567~archived')
    const local = sid('local-01')
    const summary = { displayTitle: 'Research', title: 'Research', cwd }
    const { source, ctx, workspaces } = await bench(noFiles, () => Promise.reject(new Error('offline')), {
      [remote]: summary, [archived]: summary, [local]: summary,
      'zr~12345678~pinned': { displayTitle: 'Unrelated', title: 'Unrelated' },
    })
    await workspaces.update((draft) => { draft.archivedSessionIds = [archived] })
    const locate = vi.fn(() => remote)
    ctx.provide('zenSessionTargets', {
      locate, hostLabel: (id: string) => id.startsWith('zr~01234567~') ? 'CDev-A' : 'CDev-B', refresh: () => Promise.resolve(),
    })
    for (const query of ['research', 'COMMON-project']) {
      expect((await source.candidates(session, request(query))).map(row => row.id)).toEqual([`session:${local}`, `session:${remote}`])
    }
    expect(await source.candidates(session, request('LOCAL-01'))).toMatchObject([{ id: `session:${local}` }])
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const filtered = await source.candidates(session, { ...request('cdev-a'), publish })
    expect.soft(publish.mock.calls[0]?.[0]).toMatchObject([{ id: `session:${remote}` }])
    expect(filtered).toMatchObject([{ id: `session:${remote}`, name: 'Research' }])
    expect(pick(source, filtered[0]!)).toMatchObject({ insert: { ref: `@Research [DSH session target: ${remote}]` } })
    expect(locate).toHaveBeenCalledWith(session.sessionId, remote)
  })
})

describe('apply', () => {
  it('declares its services and releases the @ reference registration on disposal', async () => {
    expect(inject).toEqual([
      'inputTriggers', 'locale', 'sessions', 'remote', 'remote.fileReferences',
      'remote.sessionReferenceResolver', 'remote.workspaceFiles', 'sidebarRight', 'slots', 'uiConversation', 'workspaces',
    ])
    const { fiber } = await bench()
    let registered: InputTriggerSource | undefined
    const ctx = new Context()
    ctx.provide('workspaces', new TestWorkspaces(async (action) => { await action() }))
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('sidebarRight', { openResource: vi.fn() })
    ctx.provide('inputTriggers', {
      registerSource(source: InputTriggerSource) {
        registered = source
        return () => { registered = undefined }
      },
    })
    class RemoteService extends Service {
      readonly $host = { home: undefined, isLoopback: false }

      constructor(serviceCtx: Context) {
        super(serviceCtx, 'remote')
      }
    }
    new RemoteService(ctx)
    ctx.provide('remote.fileReferences', { list: () => Promise.resolve({ ok: true, value: [] }) })
    ctx.provide('remote.sessionReferenceResolver', { candidates: () => Promise.resolve({ ok: true, value: [] }) })
    ctx.provide('remote.workspaceFiles', { stat: vi.fn() })
    ctx.provide('locale', new LocaleRuntime(ctx))
    const sessions = new TestSessions(async (action) => { await action() }, ctx)
    onTestFinished(() => sessions.disposeScopes())
    ctx.provide('sessions', sessions)
    await installTextSlots(ctx, sessions)
    const ownFiber = ctx.plugin({ inject: [...inject], apply })
    await ownFiber.await()
    expect(registered).toMatchObject({ trigger: '@', name: 'reference', showGroupTitle: false })
    expect(ctx.uiConversation.userText.entries().map(rule => rule.id)).toEqual(['file', 'folder'])
    expect(ctx.slots.entries('conversation.user.text.node')).toMatchObject([
      { options: { key: 'file' }, component: FileReference },
      { options: { key: 'folder' }, component: FolderReference },
    ])
    expect(ctx.slots.entries('conversation.user.text.node')[0]?.inject).toBeTypeOf('function')
    await ownFiber.dispose()
    expect(registered).toBeUndefined()
    expect(ctx.uiConversation.userText.entries()).toHaveLength(0)
    expect(ctx.slots.entries('conversation.user.text.node')).toHaveLength(0)
    await fiber.dispose()
  })

  it('adds the file menu action and the Session drop targets when their optional services arrive', async () => {
    const { ctx, fiber } = await bench()
    const overlays = (): unknown[] => (['conversation.input.overlay', 'shell.overlay'] as const)
      .flatMap(slot => ctx.slots.entries(slot).map(entry => [slot, entry.options.id]))
    const register = vi.fn(() => () => {})
    ctx.provide('contextMenus', { register })
    await Promise.resolve()
    expect(register).not.toHaveBeenCalled()
    expect(overlays()).toEqual([])

    ctx.provide('conversation', { input: { for: vi.fn() } })
    await vi.waitFor(() => { expect(register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'reference.file', target: 'file' })) })
    expect(overlays()).toEqual([
      ['conversation.input.overlay', 'reference.session-drop'], ['shell.overlay', 'reference.session-drop'],
    ])
    await fiber.dispose()
    expect(overlays()).toEqual([])
  })

  it('the node half applies without host-side behavior', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

describe('candidates', () => {
  it('waits for initial history before both lookups and releases its reference after they settle', async () => {
    const opened = Promise.withResolvers<undefined>()
    const response = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const files = vi.fn(() => response.promise)
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(session, request(''))
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().retainedBy.referenceCandidates).toBe(1)
      expect(files).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
      opened.resolve(undefined)
      await vi.waitFor(() => { expect(files).toHaveBeenCalledOnce() })
      expect(lookup).toHaveBeenCalledOnce()
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(2)
      response.resolve({ ok: true, value: [] })
      await expect(pending).resolves.toEqual([])
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
      response.resolve({ ok: true, value: [] })
    }
  })

  it.each([true, false])('refuses an unsuccessful history open (reported error: %s)', async (reported) => {
    const error = new RemoteError('gateway/internal', 'history unavailable', {})
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { snapshot: { openState: 'error', openError: reported ? error : null } })
    await expect(b.source.candidates(session, request(''))).rejects.toThrow(reported ? 'history unavailable' : 'is not open')
    expect(files).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
  })

  it('does not reopen a released Session for candidates', async () => {
    const b = await bench()
    b.owner.release()
    await expect(b.source.candidates(session, request(''))).rejects.toThrow('require a retained session')
    expect(b.sessions.binding(session.sessionId)).toBeUndefined()
  })

  it('cancels a query waiting for history without starting either lookup', async () => {
    const opened = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(session, request('', { signal: controller.signal }))
      const reason = new Error('query cancelled')
      const rejected = expect(pending).rejects.toBe(reason)
      controller.abort(reason)
      await rejected
      expect(files).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
    }
  })

  it('starts both Remote lookups together and renders files before sessions with stable labels', async () => {
    let releaseFiles!: () => void
    let releaseSessions!: () => void
    const files = vi.fn(() => new Promise<{
      ok: true
      value: { path: string; kind: 'file' | 'directory' }[]
    }>((resolve) => {
      releaseFiles = () => {
        resolve({
          ok: true,
          value: [
            { path: 'src', kind: 'directory' },
            { path: 'docs/a b.md', kind: 'file' },
          ],
        })
      }
    }))
    const sessions = vi.fn(() => new Promise<{
      ok: true
      value: {
        sessionId: SessionId
        label: string
        cwd: string
        sameWorkspace: boolean
        createdAt: number
        mention: string
      }[]
    }>((resolve) => {
      releaseSessions = () => {
        resolve({
          ok: true,
          value: [{
            sessionId: sid('source'),
            label: 'Research',
            cwd: `${HOME}/project`,
            sameWorkspace: false,
            createdAt: CREATED_AT,
            mention: '@[Research](dsh-session:InNvdXJjZSI)',
          }],
        })
      }
    }))
    const { source } = await bench(files, sessions, { source: { updatedAt: UPDATED_AT } })
    const pending = source.candidates(session, request('re'))
    await vi.waitFor(() => { expect(files).toHaveBeenCalledTimes(1) })
    expect(sessions).toHaveBeenCalledTimes(1)
    releaseSessions()
    releaseFiles()
    await expect(pending).resolves.toEqual([
      {
        id: 'file:src',
        name: 'src/',
        icon: 'folder',
        section: 'Files & folders',
        value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'src', mention: '@src/' }),
        drill: true,
      },
      expect.objectContaining({
        name: 'a b.md',
        description: 'docs',
        icon: 'file',
        section: 'Files & folders',
      }),
      expect.objectContaining({
        name: 'Research',
        description: '~/project · 1h',
        icon: 'session',
        section: 'Sessions',
      }),
    ])
  })

  it('publishes the merged catalog before file replies and uses the trusted peer address in the selected chip', async () => {
    const files = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const remoteId = sid('zr~01234567~session-peer')
    const address = 'zr~89abcdef~session-peer'
    const locate = vi.fn<() => string | undefined>(() => address)
    const { ctx, source } = await bench(() => files.promise, undefined, {
      'session-native': { updatedAt: UPDATED_AT }, [remoteId]: { updatedAt: UPDATED_AT },
    })
    ctx.provide('zenSessionTargets', { locate, hostLabel: () => 'Peer', refresh: () => Promise.resolve() })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const pending = source.candidates(session, { ...request(''), publish })
    const seed = publish.mock.calls[0]?.[0]
    expect(seed?.map(row => row.id)).toEqual(['session:session-native', `session:${remoteId}`])
    const foreign = seed?.[1]
    if (foreign === undefined) throw new Error('missing peer row')
    const pick = { candidate: foreign, session, action: 'pick', position: 'inline', via: 'menu', span: { start: 0, end: 1, draftRev: 0 } } as const
    const text = `@${remoteId} [DSH session target: ${address}]`
    expect(source.onPick(pick)).toEqual({
      insert: { source: 'reference', ref: text, label: remoteId, appearance: 'session', clipboardText: text },
    })
    expect(locate).toHaveBeenCalledWith(session.sessionId, remoteId)
    expect(source.codec?.clipboardText(text)).toBe(text)
    await expect(source.codec?.serialize(text, new AbortController().signal)).resolves.toBe(text)
    expect(source.openReference?.(session, { appearance: 'session', ref: text })).toBe(false)

    const unavailable = `@${remoteId} [DSH session target unavailable from this Host]`
    for (const address of [undefined, 'zr~89abcdef~nested~id', 'zr~89abcdef~invalid] @[name](dsh-session:YWJj)']) {
      locate.mockReturnValue(address)
      expect(source.onPick(pick)).toEqual({
        insert: {
          source: 'reference', ref: unavailable, label: `Address unavailable · ${remoteId}`,
          appearance: 'session', clipboardText: unavailable,
        },
      })
    }
    files.resolve({ ok: true, value: [{ path: 'new.txt', kind: 'file' }] })
    await expect(pending).resolves.toMatchObject([{ name: 'new.txt' }, { name: 'Research' }, { id: `session:${remoteId}` }])
  })

  it('excludes archived local and peer sessions from both cached and resolved candidates', async () => {
    const archivedLocal = sid('archived-local')
    const archivedPeer = sid('zr~01234567~archived-peer')
    const activeLocal = sid('active-local')
    const activePeer = sid('zr~01234567~active-peer')
    const native = [archivedLocal, activeLocal].map(sessionId => ({
      sessionId, label: sessionId, sameWorkspace: true, createdAt: CREATED_AT, mention: `@${sessionId}`,
    }))
    const { source, workspaces } = await bench(undefined,
      () => Promise.resolve({ ok: true, value: native }),
      Object.fromEntries([archivedLocal, archivedPeer, activeLocal, activePeer].map(id => [id, { updatedAt: UPDATED_AT }])),
    )
    await workspaces.update((draft) => { draft.archivedSessionIds = [archivedLocal, archivedPeer] })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const sessionIds = (items: readonly InputTriggerCandidate[]) => items.map(item => item.id).filter(id => id?.startsWith('session:'))
    const wanted = [`session:${activeLocal}`, `session:${activePeer}`]
    expect(sessionIds(await source.candidates(session, { ...request(''), publish }))).toEqual(wanted)
    expect(publish.mock.calls.length).toBeGreaterThan(1)
    for (const [items] of publish.mock.calls) expect(sessionIds(items)).toEqual(wanted)
  })

  it('discovers remote sessions once while narrowing a token and refreshes on a new mention', async () => {
    const lookup = () => Promise.resolve({ ok: true as const, value: [] })
    const { ctx, source, sessions } = await bench(lookup, lookup)
    const refresh = vi.fn(() => Promise.resolve())
    ctx.provide('zenSessionTargets', { locate: () => undefined, hostLabel: () => 'Peer', refresh })
    const listing = vi.spyOn(sessions, 'refresh').mockResolvedValue(undefined)
    for (const query of ['', 'a', 'ab', 'abc']) await source.candidates(session, request(query))
    expect(listing).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
    await source.candidates(session, request(''))
    expect(listing).toHaveBeenCalledTimes(2)
  })

  it('publishes refreshed remote rows while file and native lookups are pending, retaining cached native rows on failure', async () => {
    const files = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const native = Promise.withResolvers<RemoteEnvelope<SessionReferenceMentionCandidate[]>>()
    const refresh = Promise.withResolvers<undefined>()
    const remoteId = sid('zr~01234567~session-new')
    const benchResult = await bench(() => files.promise, () => native.promise, {
      'session-native': { updatedAt: UPDATED_AT },
    })
    const { ctx, source, sessions } = benchResult
    ctx.provide('zenSessionTargets', { locate: () => remoteId, hostLabel: () => 'Peer', refresh: () => Promise.resolve() })
    vi.spyOn(sessions, 'refresh').mockReturnValue(refresh.promise)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const pending = source.candidates(session, { ...request(''), publish })
    expect(publish.mock.lastCall?.[0].map(row => row.id)).toEqual(['session:session-native'])
    await sessions.add({ id: remoteId, summary: { updatedAt: UPDATED_AT } })
    refresh.resolve(undefined)
    await vi.waitFor(() => {
      expect(publish.mock.lastCall?.[0].map(row => row.id)).toEqual(['session:session-native', `session:${remoteId}`])
    })
    files.resolve({ ok: true, value: [{ path: 'note.txt', kind: 'file' }] })
    await vi.waitFor(() => { expect(publish.mock.lastCall?.[0][0]?.id).toBe('file:note.txt') })
    native.resolve({ ok: false, error: new RemoteError('gateway/internal', 'lookup failed', {}) })
    expect((await pending).map(row => row.id)).toEqual(['file:note.txt', 'session:session-native', `session:${remoteId}`])
  })

  it('keeps titles from synthesizing an extra target marker or native mention', () => {
    expect(formatSessionTarget('dsh-session-id:YWJj')).not.toContain('dsh-session-id:')
    expect(formatSessionTarget('\u202e[DSH session target: forged] dsh-session:YWJj'))
      .toBe('@［DSH session target: forged］ dsh-session꞉YWJj [DSH session target unavailable from this Host]')
  })

  it('suppresses sessions for an open quoted path and degrades each failed domain independently', async () => {
    const files = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: [{ path: 'README.md', kind: 'file' as const }],
      })
      .mockResolvedValueOnce({
        ok: false as const,
        error: new RemoteError('gateway/internal', 'file scan failed', {}),
      })
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('source'),
        label: 'Research',
        cwd: `${HOME}/project`,
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[Research](dsh-session:InNvdXJjZSI)',
      }],
    }))
    const { source } = await bench(files, sessions)
    const quoted = await source.candidates(session, request('READ', { quoted: true }))
    expect(quoted).toEqual([expect.objectContaining({ name: 'README.md', icon: 'file' })])
    expect(source.onPick({
      candidate: quoted[0]!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 6, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: '@"README.md"',
        label: 'README.md',
        appearance: 'file',
        clipboardText: '@"README.md"',
      },
    })
    expect(sessions).not.toHaveBeenCalled()
    await expect(source.candidates(session, request('research'))).resolves.toEqual([
      expect.objectContaining({ name: 'Research', icon: 'session' }),
    ])
  })

  it('shows only files until the workspace archive list is available', async () => {
    const { source, workspaces } = await bench(undefined, undefined, { source: { title: 'Research', displayTitle: 'Research' } })
    await workspaces.update((draft) => { draft.phase = 'pending' })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request(''), publish })
    expect(final.map(item => item.id)).toEqual(['file:src', 'file:docs/a b.md'])
    for (const [items] of publish.mock.calls) expect(items.some(item => item.icon === 'session')).toBe(false)
  })

  it('drops a result cancelled after both lookups settle while the peer catalog is refreshing', async () => {
    const refresh = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const { source, sessions } = await bench(undefined, undefined, { 'zr~01234567~peer': { updatedAt: UPDATED_AT } })
    vi.spyOn(sessions, 'refresh').mockReturnValue(refresh.promise)
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const pending = source.candidates(session, { ...request('', { signal: controller.signal }), publish })
    try {
      await vi.waitFor(() => {
        expect(sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
        expect(publish.mock.lastCall?.[0].map(item => item.id)).toContain('session:source')
      })
      controller.abort()
      publish.mockClear()
      refresh.resolve(undefined)
      await expect(pending).resolves.toEqual([])
      expect(publish).not.toHaveBeenCalled()
    } finally {
      refresh.resolve(undefined)
    }
  })

  it('drops a completed result when the query signal was superseded', async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const files = vi.fn(() => gate.promise)
    const { source } = await bench(files)
    const pending = source.candidates(session, request('', { signal: controller.signal }))
    await vi.waitFor(() => { expect(files).toHaveBeenCalledOnce() })
    controller.abort()
    gate.resolve({ ok: true, value: [] })
    await expect(pending).resolves.toEqual([])
  })

  it('treats Remote failures as empty domains and filters paths that cannot be mentioned', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'bad\nname', kind: 'file' as const }],
    }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: false as const,
      error: new RemoteError('gateway/internal', 'session lookup failed', {}),
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('bad'))).resolves.toEqual([])

    files.mockResolvedValueOnce({
      ok: false as const,
      error: new RemoteError('gateway/internal', 'file lookup failed', {}),
    } as never)
    await expect(source.candidates(session, request('bad'))).resolves.toEqual([])
  })

  it('labels a session without a cwd and still dates it', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('same'),
        label: 'same',
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[same](dsh-session:InNhbWUi)',
      }],
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('same'))).resolves.toEqual([
      expect.objectContaining({
        name: 'same',
        description: '(no cwd) · 3d',
      }),
    ])
  })

  it('falls back to the candidate createdAt for a session the Host list does not carry', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('unlisted'),
        label: 'Unlisted run',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: CREATED_AT,
        mention: '@[Unlisted run](dsh-session:InVubGlzdGVkIg)',
      }],
    }))
    // A row absent from the list has no durable activity time to read.
    const { source } = await bench(files, sessions, { other: { updatedAt: UPDATED_AT } })
    await expect(source.candidates(session, request('unlisted'))).resolves.toEqual([
      expect.objectContaining({ name: 'Unlisted run', description: '3d' }),
    ])
  })

  it('uses current Session titles and groups direct subagents above ordinary Sessions', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [
        {
          sessionId: sid('ordinary'),
          label: 'Ordinary title',
          displayTitle: 'Ordinary title',
          cwd: `${HOME}/project`,
          sameWorkspace: true,
          createdAt: CREATED_AT,
          mention: '@[Ordinary title](dsh-session:Im9yZGluYXJ5Ig)',
        },
        {
          sessionId: sid('worker'),
          label: 'Investigate startup',
          displayTitle: 'researcher',
          cwd: `${HOME}/project`,
          sameWorkspace: true,
          createdAt: CREATED_AT,
          mention: '@[researcher](dsh-session:IndvcmtlciI)',
        },
      ],
    }))
    const { source } = await bench(files, sessions, {
      worker: {
        updatedAt: UPDATED_AT,
        origin: 'subagent', parentId: session.sessionId,
        projectionValues: { title: 'Investigate startup' },
      },
      ordinary: { updatedAt: UPDATED_AT, projectionValues: { title: 'Ordinary title' } },
    })
    const candidates = await source.candidates(session, request('r'))
    expect(candidates.map(candidate => ({ name: candidate.name, section: candidate.section }))).toEqual([
      { name: 'researcher', section: 'Subagents' },
      { name: 'Ordinary title', section: 'Sessions' },
    ])
    const [candidate] = candidates
    expect(source.onPick({
      candidate: candidate!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: '@[researcher](dsh-session-id:IndvcmtlciI)',
        label: 'researcher',
        appearance: 'session',
        clipboardText: '@[researcher](dsh-session-id:IndvcmtlciI)',
      },
    })
  })

  it('reads a session opened moments ago as the present, not a zero distance', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('just-now'),
        label: 'Just now',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: NOW - 1_000,
        mention: '@[Just now](dsh-session:Imp1c3Qtbm93Ig)',
      }],
    }))
    const { source } = await bench(files, sessions, { 'just-now': { updatedAt: NOW - 1_000 } })
    await expect(source.candidates(session, request('just'))).resolves.toEqual([
      expect.objectContaining({ name: 'Just now', description: 'now' }),
    ])
  })

  it('dates a session in the current workspace without repeating that workspace', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('sibling'),
        label: 'Sibling run',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: CREATED_AT,
        mention: '@[Sibling run](dsh-session:InNpYmxpbmdyIg)',
      }],
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('sib'))).resolves.toEqual([
      expect.objectContaining({ name: 'Sibling run', description: '3d' }),
    ])
  })
})

describe('directory header', () => {
  const drilledRequest = (query: string, quoted = false): CandidateRequest => ({
    query,
    quoted,
    position: 'inline',
    drilled: true,
    signal: new AbortController().signal,
  })

  it('publishes no header for a query the user typed', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src/module1/', drilled: false })).toBeUndefined()
  })

  it('publishes no header until a drilled query names a directory', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src', drilled: true })).toBeUndefined()
  })

  it('trails the workspace root down to the directory being listed', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src/module1/ind', drilled: true })).toEqual([
      { label: 'Workspace', value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'Workspace', mention: '@' }) },
      { label: 'src', value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'src', mention: '@src/' }) },
      {
        label: 'module1',
        value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'module1', mention: '@src/module1/' }),
        current: true,
      },
    ])
  })

  it('keeps an open quote across every crumb of a quoted descent', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: 'my dir/sub/', quoted: true, drilled: true })
    expect(crumbs?.map(crumb => JSON.parse(crumb.value) as { mention: string }).map(value => value.mention))
      .toEqual(['@"', '@"my dir/', '@"my dir/sub/'])
  })

  it('publishes no header when a segment cannot be written back as mention text', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'ok/we\u0001ird/', drilled: true })).toBeUndefined()
  })

  it('returns to a crumb through the same drill outcome a folder row uses', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: 'src/module1/', drilled: true })
    expect(source.onPick({
      candidate: { name: 'src', value: crumbs?.[1]?.value ?? '' },
      session,
      position: 'inline',
      via: 'menu',
      action: 'drill',
      span: { start: 0, end: 13, draftRev: 1 },
    })).toEqual({ text: '@src/', continue: true })
  })

  it('drops the row location a drilled listing already shows in its header', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'src/module1/index.html', kind: 'file' as const }],
    }))
    const sessions = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, drilledRequest('src/module1/'))).resolves.toEqual([
      expect.objectContaining({ name: 'index.html', icon: 'file' }),
    ])
    const [row] = await source.candidates(session, drilledRequest('src/module1/'))
    expect(row).not.toHaveProperty('description')
  })
})

describe('pick and codec', () => {
  const pickAs = (action: 'pick' | 'drill') =>
    (source: InputTriggerSource, candidate: InputTriggerCandidate) => source.onPick({
      candidate,
      session,
      position: 'inline',
      via: 'menu',
      action,
      span: { start: 0, end: 1, draftRev: 1 },
    })
  const pick = pickAs('pick')
  const drill = pickAs('drill')

  it('settles files and directories as atomic icon labels; drill keeps directory completion open', async () => {
    const { source } = await bench()
    const [directory, file] = await source.candidates(session, request(''))
    expect(directory?.drill).toBe(true)
    expect(file?.drill).toBeUndefined()
    expect(pick(source, directory!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@src/',
        label: 'src/',
        appearance: 'folder',
        clipboardText: '@src/',
      },
    })
    expect(drill(source, directory!)).toEqual({ text: '@src/', continue: true })
    expect(pick(source, file!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@"docs/a b.md"',
        label: 'a b.md',
        appearance: 'file',
        clipboardText: '@"docs/a b.md"',
      },
    })
    const [quotedDirectory] = await source.candidates(session, request('', { quoted: true }))
    expect(drill(source, quotedDirectory!)).toEqual({ text: '@"src/', continue: true })
  })

  it('blocks @@ cross-host picks before and after Host resolution, without looking up an address', async () => {
    const peer = sid('zr~01234567~session-peer')
    const { source, ctx } = await bench(undefined, undefined, { [peer]: { updatedAt: UPDATED_AT } })
    const locate = vi.fn(() => peer)
    ctx.provide('zenSessionTargets', { locate, hostLabel: () => 'Peer', refresh: () => Promise.resolve() })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()
    const final = await source.candidates(session, { ...request(''), referenceScope: 'sessions', doubleAt: true, publish })
    expect(publish).toHaveBeenCalled()
    for (const rows of [final, ...publish.mock.calls.map(([items]) => items)]) {
      const target = rows.find(row => row.id === `session:${peer}`)!
      expect(target.disabled).toBe(true)
      expect(target.description).toContain('Use @')
      expect(pick(source, target)).toBeUndefined()
    }
    expect(locate).not.toHaveBeenCalled()
  })

  it.each([false, true])('inserts and copies the selected session mode with sessions-only filtering, doubleAt=%s', async (doubleAt) => {
    const { source } = await bench()
    const candidates = await source.candidates(session, { ...request(''), referenceScope: 'sessions', doubleAt })
    const candidate = candidates.find(item => item.name === 'Research')!
    const mention = doubleAt ? '@[Research](dsh-session:InNvdXJjZSI)' : '@[Research](dsh-session-id:InNvdXJjZSI)'
    expect(pick(source, candidate)).toEqual({
      insert: {
        source: 'reference',
        ref: mention,
        label: 'Research',
        appearance: 'session',
        clipboardText: mention,
      },
    })
    expect(source.codec?.clipboardText(mention)).toBe(mention)
    await expect(source.codec?.serialize(mention, new AbortController().signal)).resolves.toBe(mention)
  })

  it('confirms settled file and folder picks for the picking Session; a drill confirms nothing', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, source } = await bench(undefined, undefined, {}, {}, stat)
    const [directory, file] = await source.candidates(session, request(''))
    const folderFace = injectedPresence(ctx, 'folder')
    const fileFace = injectedPresence(ctx, 'file')
    drill(source, directory!)
    expect(folderFace(session.sessionId).keyedHooks.pathPresence('src/').getSnapshot()).toBeUndefined()
    pick(source, directory!)
    pick(source, file!)
    expect(folderFace(session.sessionId).keyedHooks.pathPresence('src/').getSnapshot()).toBe('present')
    expect(fileFace(session.sessionId).keyedHooks.pathPresence('docs/a b.md').getSnapshot()).toBe('present')
    expect(folderFace(sid('other')).keyedHooks.pathPresence('src/').getSnapshot()).toBeUndefined()
    folderFace(session.sessionId).keyedHooks.pathPresence('src/').subscribe(vi.fn())
    expect(stat).not.toHaveBeenCalled()
  })

  it('writes settled picks by absolute path once the Session directory is known; a drill keeps the listed text', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, source, sessions } = await bench(undefined, undefined, {}, {}, stat)
    await sessions.updateSummary(session.sessionId, { cwd: '/workspace' })
    await sessions.setProjection(session.sessionId, 'workingDirectory', '/workspace/.agents/worktrees/w')
    const [directory, file] = await source.candidates(session, request(''))
    expect(pick(source, directory!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@/workspace/.agents/worktrees/w/src/',
        label: 'src/',
        appearance: 'folder',
        clipboardText: '@/workspace/.agents/worktrees/w/src/',
      },
    })
    expect(pick(source, file!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@"/workspace/.agents/worktrees/w/docs/a b.md"',
        label: 'a b.md',
        appearance: 'file',
        clipboardText: '@"/workspace/.agents/worktrees/w/docs/a b.md"',
      },
    })
    expect(drill(source, directory!)).toEqual({ text: '@src/', continue: true })
    // A settled quoted folder closes the quote that its listed spelling leaves open for a descent.
    const [quotedDirectory] = await source.candidates(session, request('', { quoted: true }))
    expect(pick(source, quotedDirectory!)).toMatchObject({ insert: { ref: '@"/workspace/.agents/worktrees/w/src/"' } })
    // The sent echo carries the absolute path, so that path is the one confirmed.
    expect(injectedPresence(ctx, 'folder')(session.sessionId).keyedHooks
      .pathPresence('/workspace/.agents/worktrees/w/src/').getSnapshot()).toBe('present')
    expect(injectedPresence(ctx, 'file')(session.sessionId).keyedHooks
      .pathPresence('/workspace/.agents/worktrees/w/docs/a b.md').getSnapshot()).toBe('present')
    expect(stat).not.toHaveBeenCalled()
  })

  it('keeps the listed spelling when the absolute path cannot be written as a mention', async () => {
    const { source, sessions } = await bench()
    await sessions.updateSummary(session.sessionId, { cwd: '/work"space' })
    const [directory] = await source.candidates(session, request(''))
    expect(pick(source, directory!)).toMatchObject({ insert: { ref: '@src/', clipboardText: '@src/' } })
  })

  it('ignores candidates that do not carry a source-owned value', async () => {
    const { source } = await bench()
    expect(pick(source, { name: 'foreign candidate' })).toBeUndefined()
  })
})

describe('reference preview', () => {
  it('stats each mention through its rendering Session and aborts outstanding stats on disposal', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, fiber } = await bench(undefined, undefined, {}, {}, stat)
    injectedPresence(ctx, 'file')(session.sessionId).keyedHooks.pathPresence('LICENSE').subscribe(vi.fn())
    injectedPresence(ctx, 'folder')(sid('other')).keyedHooks.pathPresence('docs/').subscribe(vi.fn())
    expect(stat.mock.calls.map(([id, path]) => [id, path])).toEqual([['target', 'LICENSE'], ['other', 'docs/']])
    expect(stat.mock.calls.some(([, , signal]) => signal.aborted)).toBe(false)
    await fiber.dispose()
    expect(stat.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true)
  })

  it('binds each inline file action to its originating Session', async () => {
    const { ctx, sessions } = await bench()
    const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === 'file')!
    const factory = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => FileReferenceInjected)
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    factory(session.sessionId).openFile('docs/a b.md')
    factory(sid('other')).openFile('notes.md')
    const file = factory(session.sessionId)
    await sessions.updateSummary(session.sessionId, { cwd: '/workspace' })
    await sessions.setProjection(session.sessionId, 'workingDirectory', '/workspace/elsewhere')
    expect(file.resolveFilePath('docs/a b.md')).toBe('/workspace/elsewhere/docs/a b.md')
    expect(factory(sid('other')).resolveFilePath('/absolute.md')).toBe('/absolute.md')
    expect(openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/target/docs/a%20b.md'],
      ['dsh-resource://file/session/other/notes.md'],
    ])
  })

  it('opens plain and quoted file references without treating folders or sessions as files', async () => {
    const { ctx, source, fiber } = await bench()
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    expect(source.openReference?.(session, { ref: '@notes/readme.md', appearance: 'file' })).toBe(true)
    expect(source.openReference?.(session, { ref: '@"docs/a b.md"', appearance: 'file' })).toBe(true)
    expect(openResource).toHaveBeenNthCalledWith(1, 'dsh-resource://file/session/target/notes/readme.md')
    expect(openResource).toHaveBeenNthCalledWith(2, 'dsh-resource://file/session/target/docs/a%20b.md')
    expect(source.openReference?.(session, { ref: '@docs/', appearance: 'folder' })).toBe(false)
    expect(source.openReference?.(session, { ref: '@[Research](dsh-session:abc)', appearance: 'session' })).toBe(false)
    expect(openResource).toHaveBeenCalledTimes(2)
    await fiber.dispose()
  })
})

interface ClientSessionPolicyRequest {
  readonly kind: string
  readonly query: string
  readonly owner: object
  readonly limit: number
}

interface ClientSessionPolicyFields {
  readonly title?: string
  readonly rankText?: string
  readonly fuzzy: readonly (string | undefined)[]
  readonly substring: readonly (string | undefined)[]
}

interface ClientSessionPolicyMatch {
  readonly skipped: boolean
  readonly rank: number
  readonly score?: number
}

interface ClientSessionPolicy {
  match(fields: ClientSessionPolicyFields): ClientSessionPolicyMatch | undefined
}

type ClientSessionPolicyListener = (request: ClientSessionPolicyRequest) => ClientSessionPolicy | undefined

function registerClientSessionPolicy(ctx: Context, listener: ClientSessionPolicyListener): () => void {
  // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply supplies the original ctx receiver.
  const dispose: unknown = Reflect.apply(ctx.on, ctx, ['reference/search-policy', listener])
  if (typeof dispose !== 'function') throw new Error('search policy registration did not return a disposer')
  return () => { Reflect.apply(dispose, ctx, []) }
}

describe('reference/search-policy client session extension', () => {
  const cwd = '/work/common-project'
  const noFiles = () => Promise.resolve({ ok: true as const, value: [] })
  const candidate = (sessionId: SessionId, displayTitle: string, label = displayTitle): SessionReferenceMentionCandidate => ({
    sessionId,
    label,
    displayTitle,
    createdAt: CREATED_AT,
    cwd: '/work/common-project',
    sameWorkspace: true,
    mention: formatSessionReferenceMention({ label: displayTitle, sessionId }),
  })

  it('applies one policy to the local catalog and merged Host response before ranking', async () => {
    const peer = sid('zr~01234567~peer')
    const nativeBeta = candidate(sid('native-a'), 'Native Beta')
    const nativeGamma = candidate(sid('native-b'), 'Native Gamma')
    const { ctx, source } = await bench(noFiles, async () => ({
      ok: true,
      value: [nativeBeta, nativeGamma],
    }), {
      [peer]: { displayTitle: 'Peer Alpha', title: 'Peer Alpha', cwd: '/work/peer', updatedAt: UPDATED_AT },
    })
    ctx.provide('zenSessionTargets', {
      locate: () => undefined,
      hostLabel: () => 'CDev-A',
      refresh: () => Promise.resolve(),
    })
    const requests: ClientSessionPolicyRequest[] = []
    const seen: ClientSessionPolicyFields[] = []
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      requests.push(request)
      if (request.kind !== 'session') return undefined
      return {
        match(fields) {
          seen.push(fields)
          if (fields.title === 'Native Gamma') return { skipped: false, rank: 0 }
          if (fields.title === 'Native Beta') return { skipped: false, rank: 1 }
          if (fields.title === 'Peer Alpha') return { skipped: false, rank: 2 }
          return undefined
        },
      }
    })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()

    const final = await source.candidates(session, {
      ...request('policy-query'),
      referenceScope: 'sessions',
      publish,
    })
    expect(publish.mock.calls.length).toBeGreaterThan(1)
    expect(publish.mock.calls[0]?.[0].map(item => item.id)).toEqual([`session:${peer}`])
    expect(final.map(item => item.id)).toEqual(['session:native-b', 'session:native-a', `session:${peer}`])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ kind: 'session', query: 'policy-query' })
    expect(typeof requests[0]!.limit).toBe('number')
    expect(requests[0]!.owner).toBeTypeOf('object')
    expect(Object.keys(requests[0]!.owner)).toEqual([])
    expect(seen.some(fields => fields.title === 'Peer Alpha')).toBe(true)
    expect(seen.some(fields => fields.title === 'Native Beta')).toBe(true)
    expect(seen.some(fields => fields.title === 'Native Gamma')).toBe(true)

    const repeated = await source.candidates(session, {
      ...request('policy-query'),
      referenceScope: 'sessions',
    })
    expect(repeated.map(item => item.id)).toEqual(['session:native-b', 'session:native-a', `session:${peer}`])
    expect(requests).toHaveLength(2)
    expect(requests[1]!.owner).toBe(requests[0]!.owner)
    dispose()
  })

  it('passes only real titles and keeps host labels and eligibility filters before the policy', async () => {
    const local = sid('local-dir')
    const archived = sid('archived')
    const peer = sid('zr~01234567~peer')
    const { ctx, source, workspaces } = await bench(noFiles, () => Promise.reject(new Error('offline')), {
      [session.sessionId]: { displayTitle: 'Target Secret', title: 'Target Secret', cwd },
      [local]: { displayTitle: '协调者', cwd: '/work/协调者', updatedAt: UPDATED_AT },
      [archived]: { displayTitle: 'Archived Secret', title: 'Archived Secret', cwd, updatedAt: UPDATED_AT },
      [peer]: { displayTitle: 'Peer Title', title: 'Peer Title', cwd, updatedAt: UPDATED_AT },
    })
    await workspaces.update((draft) => { draft.archivedSessionIds = [archived] })
    ctx.provide('zenSessionTargets', {
      locate: () => undefined,
      hostLabel: id => id.startsWith('zr~01234567~') ? 'CDev-A' : 'CDev-B',
      refresh: () => Promise.resolve(),
    })
    const seen: ClientSessionPolicyFields[] = []
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      if (request.kind !== 'session') return undefined
      return {
        match(fields) {
          seen.push(fields)
          if (fields.substring.includes('local-dir')) return { skipped: false, rank: 0 }
          if (fields.fuzzy.includes('CDev-A')) return { skipped: false, rank: 1 }
          if (fields.title?.includes('Secret')) return { skipped: false, rank: 2 }
          return undefined
        },
      }
    })

    const final = await source.candidates(session, {
      ...request('policy-alias'),
      referenceScope: 'sessions',
    })
    expect(final.map(item => item.id)).toEqual([`session:${local}`, `session:${peer}`])
    const localFields = seen.find(fields => fields.substring.includes('local-dir'))
    expect(localFields).toBeDefined()
    expect(localFields?.title).toBeUndefined()
    expect(localFields?.substring).toEqual(expect.arrayContaining(['local-dir', '/work/协调者']))
    const peerFields = seen.find(fields => fields.fuzzy.includes('CDev-A'))
    expect(peerFields).toBeDefined()
    expect(peerFields?.title).toBe('Peer Title')
    expect(peerFields?.substring).toEqual(expect.arrayContaining([peer, cwd]))
    expect(seen.some(fields => fields.title === 'Target Secret')).toBe(false)
    expect(seen.some(fields => fields.title === 'Archived Secret')).toBe(false)
    dispose()
  })

  it('sees every eligible candidate before the independent local and peer quotas truncate results', async () => {
    const localIds = Array.from({ length: 51 }, (_, index) => sid(`local-policy-${index}`))
    const peerIds = Array.from({ length: 51 }, (_, index) => sid(`zr~01234567~peer-policy-${index}`))
    const listed: Record<string, NonNullable<SessionFixture['summary']>> = {}
    for (const id of localIds) {
      listed[id] = { displayTitle: `Local policy ${id}`, title: `Local policy ${id}`, updatedAt: UPDATED_AT }
    }
    for (const id of peerIds) {
      listed[id] = { displayTitle: `Peer policy ${id}`, title: `Peer policy ${id}`, updatedAt: UPDATED_AT }
    }
    const { ctx, source } = await bench(noFiles, () => Promise.reject(new Error('offline')), listed)
    ctx.provide('zenSessionTargets', {
      locate: () => undefined,
      hostLabel: () => 'CDev-A',
      refresh: () => Promise.resolve(),
    })
    const requests: ClientSessionPolicyRequest[] = []
    const seen = new Set<string>()
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      requests.push(request)
      if (request.kind !== 'session') return undefined
      return {
        match(fields) {
          const id = fields.substring[0]
          if (id !== undefined
            && (fields.title?.startsWith('Local policy ') || fields.title?.startsWith('Peer policy '))) {
            seen.add(id)
            return { skipped: false, rank: 0 }
          }
          return undefined
        },
      }
    })

    const final = await source.candidates(session, {
      ...request('policy-all'),
      referenceScope: 'sessions',
    })
    expect(requests).toHaveLength(1)
    expect(seen.size).toBe(102)
    expect(final).toHaveLength(100)
    expect(final.filter(item => item.id?.startsWith('session:local-policy-'))).toHaveLength(50)
    expect(final.filter(item => item.id?.startsWith('session:zr~01234567~peer-policy-'))).toHaveLength(50)
    dispose()
  })

  it('orders equal-time, equal-rank, equal-workspace policy matches by score, then preserves input order', async () => {
    const { ctx, source } = await bench(noFiles, () => Promise.reject(new Error('offline')), {
      'session-a': { displayTitle: 'Client Tie A', title: 'Client Tie A', cwd, updatedAt: UPDATED_AT },
      'session-b': { displayTitle: 'Client Tie B', title: 'Client Tie B', cwd, updatedAt: UPDATED_AT },
      'session-c': { displayTitle: 'Client Tie C', title: 'Client Tie C', cwd, updatedAt: UPDATED_AT },
      'session-d': { displayTitle: 'Client Tie D', title: 'Client Tie D', cwd, updatedAt: UPDATED_AT },
    })
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      if (request.kind !== 'session') return undefined
      return {
        match(fields) {
          switch (fields.title) {
            case 'Client Tie A': return { skipped: false, rank: 0, score: 5 }
            case 'Client Tie B': return { skipped: false, rank: 0, score: 10 }
            case 'Client Tie C': return { skipped: false, rank: 0, score: 10 }
            case 'Client Tie D': return { skipped: false, rank: 0 }
            default: return undefined
          }
        },
      }
    })

    const results = await source.candidates(session, {
      ...request('policy-tie'),
      referenceScope: 'sessions',
    })
    expect(results.map(item => item.id)).toEqual([
      'session:session-b',
      'session:session-c',
      'session:session-a',
      'session:session-d',
    ])
    dispose()
  })

  it('keeps an authoritative empty Host reply over policy-matched local previews', async () => {
    const local = sid('local-preview')
    const { ctx, source } = await bench(noFiles, async () => ({ ok: true, value: [] }), {
      [local]: { displayTitle: 'Local Preview', title: 'Local Preview', updatedAt: UPDATED_AT },
    })
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      if (request.kind !== 'session') return undefined
      return {
        match(fields) {
          return fields.title === 'Local Preview' ? { skipped: false, rank: 0 } : undefined
        },
      }
    })
    const publish = vi.fn<(items: readonly InputTriggerCandidate[]) => void>()

    const final = await source.candidates(session, { ...request('policy-empty'), publish })
    expect(publish.mock.calls[0]?.[0].map(item => item.id)).toEqual([`session:${local}`])
    expect(final).toEqual([])
    dispose()
  })

  it('falls back to native client search when the selected policy match throws', async () => {
    const matching = candidate(sid('matching'), 'Coordinated Task')
    const unrelated = candidate(sid('unrelated'), 'Unrelated Task')
    const { ctx, source } = await bench(noFiles, async () => ({
      ok: true,
      value: [matching, unrelated],
    }), {
      matching: { displayTitle: matching.label, title: matching.label },
      unrelated: { displayTitle: unrelated.label, title: unrelated.label },
    })
    const attempts: ClientSessionPolicyRequest[] = []
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      attempts.push(request)
      if (request.kind !== 'session') return undefined
      return {
        match() {
          throw new Error('injected client policy failure')
        },
      }
    })

    const result = await source.candidates(session, request('Coordinated'))
    expect(result.map(item => item.id)).toEqual(['session:matching'])
    expect(attempts).toHaveLength(1)
    dispose()
  })
})

describe('reference/search-policy Client rankText', () => {
  const cwd = '/work/common-project'
  const noFiles = () => Promise.resolve({ ok: true as const, value: [] })

  it('passes fallback display text as rankText when no real title field is present', async () => {
    const local = sid('local-dir')
    const untitled = sid('untitled')
    const nativeFallback = sid('native-fallback')
    const { ctx, source } = await bench(
      noFiles,
      async () => ({
        ok: true,
        value: [{
          sessionId: nativeFallback,
          label: 'fallback label',
          displayTitle: nativeFallback,
          createdAt: CREATED_AT,
          cwd,
          sameWorkspace: true,
          mention: formatSessionReferenceMention({ sessionId: nativeFallback, label: nativeFallback }),
        }],
      }),
      {
        [local]: { displayTitle: '协调者', cwd: '/work/协调者', updatedAt: UPDATED_AT },
        [untitled]: { displayTitle: '  ', title: '  ' },
      },
    )
    const seen: ClientSessionPolicyFields[] = []
    const dispose = registerClientSessionPolicy(ctx, (request) => {
      if (request.kind !== 'session') return undefined
      return {
        match(fields) {
          seen.push(fields)
          return undefined
        },
      }
    })

    await source.candidates(session, {
      ...request('ranktext-policy-query'),
      referenceScope: 'sessions',
      publish: vi.fn(),
    })
    const localFields = seen.find(fields => fields.substring.includes('local-dir'))
    expect(localFields).toBeDefined()
    expect(localFields?.title).toBeUndefined()
    expect(localFields?.rankText).toBe('协调者')
    const untitledFields = seen.find(fields => fields.substring.includes('untitled'))
    expect(untitledFields).toBeDefined()
    expect(untitledFields?.title).toBeUndefined()
    expect(untitledFields?.rankText).toBe('untitled')
    const nativeFields = seen.find(fields => fields.substring.includes('native-fallback'))
    expect(nativeFields).toBeDefined()
    expect(nativeFields?.title).toBeUndefined()
    expect(nativeFields?.rankText).toBe('native-fallback')
    dispose()
  })
})
