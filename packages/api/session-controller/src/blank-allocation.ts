/** Durable interactive opens. Ordinary plugin creation retains its own identity and reuse rules. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import type { SessionCommandController } from './commands.ts'
import type { SessionAllocateBlankRequest, SessionAllocateBlankValue } from './types.ts'

const input = z.strictObject({
  openRequestId: z.string().min(1).max(256).refine(id => id.trim() === id && !/\p{Cc}/u.test(id)),
  workspaceId: z.string().min(1),
  agentPreset: z.string().min(1).exactOptional(),
})

const receipt = z.object({
  workspaceId: z.string(), workspacePath: z.string(), workspaceCreatedAt: z.string(),
  requestedPreset: z.string().nullable(), sessionId: z.string().min(1).transform(id => SessionId(id)),
  created: z.object({ at: z.number(), preset: z.string().nullable() }).nullable(),
})
type Receipt = z.infer<typeof receipt>
type Authorize = (sessionId?: SessionId) => void

// Single-document storage rejects unreadable receipts. The per-record JSON layout may silently
// drop unreadable records, which would allow a second allocation after a restart.
const spec = defineDomain({
  name: 'session_blank_allocation', version: 1,
  tables: { requests: domainTable<string, Receipt>(receipt) },
})

function conflict(sessionId: SessionId): never {
  throw new RemoteError('session/reuse-conflict', 'The original Session allocation cannot be used for this request.', { sessionId })
}

/** One allocator per Host controller. Different opens never compete for an existing blank. */
export class BlankAllocation {
  private opening?: Promise<Domain<typeof spec>>
  private readonly pending = new Map<string, Promise<void>>()

  constructor(private readonly ctx: Context, private readonly commands: SessionCommandController) {}

  /**
   * Serialize interactive opens by request ID and persist the reserved Session identity before creation.
   * @param request - Workspace, optional preset and open request ID shared by retries.
   * @param authorize - recheck the caller's Workspace access and, when supplied, Session access.
   * @returns the allocated Session and whether a prior reservation already had a matching Session header.
   */
  async allocate(request: SessionAllocateBlankRequest, authorize: Authorize): Promise<SessionAllocateBlankValue> {
    if (!input.safeParse(request).success) {
      throw new RemoteError('gateway/bad-request', 'Invalid interactive Session allocation request.', {})
    }
    const snapshot = { ...request }
    const key = snapshot.openRequestId
    const previous = this.pending.get(key) ?? Promise.resolve()
    const result = previous.then(() => this.open(snapshot, authorize))
    const settled = result.then(() => undefined, () => undefined)
    this.pending.set(key, settled)
    try {
      return await result
    } finally {
      if (this.pending.get(key) === settled) this.pending.delete(key)
    }
  }

  private async openDomain(): Promise<Domain<typeof spec>> {
    const storage = this.ctx.get('storageDomain')
    if (!storage) throw new RemoteError('gateway/internal', 'Session allocation storage is unavailable.', {})
    const domain = await storage.open(spec)
    try {
      this.ctx.effect(() => () => domain.close(), 'session.blankAllocationClose')
      return domain
    } catch (error) {
      await domain.close()
      throw error
    }
  }

  private async open(request: SessionAllocateBlankRequest, authorize: Authorize): Promise<SessionAllocateBlankValue> {
    authorize()
    const { workspaceId, agentPreset, openRequestId } = request
    const domain = await (this.opening ??= this.openDomain().catch((error: unknown) => {
      delete this.opening
      throw error
    }))
    const records = domain.table('requests')
    const saved = records.get(openRequestId)
    if (saved) {
      authorize(saved.sessionId)
      if (saved.workspaceId !== workspaceId || saved.requestedPreset !== (agentPreset ?? null)) conflict(saved.sessionId)
    }
    const workspace = this.commands.requireWorkspace(workspaceId)
    const record = saved ?? {
      workspaceId, workspacePath: workspace.path, workspaceCreatedAt: workspace.createdAt,
      requestedPreset: agentPreset ?? null, sessionId: SessionId(`session-${randomUUID()}`), created: null,
    }
    const { sessionId } = record
    const check = (attached: boolean): void => {
      this.ctx.fiber.assertActive()
      authorize(saved !== undefined || attached ? sessionId : undefined)
      const registry = this.ctx.workspaceRegistry
      if (registry.get(workspaceId) !== workspace || workspace.path !== record.workspacePath
        || workspace.createdAt !== record.workspaceCreatedAt || registry.archivedSessionIds.includes(sessionId)
        || (attached && !workspace.sessionIds.includes(sessionId))) conflict(sessionId)
    }
    check(false)
    // Reserve the Host-generated ID before any create side effect. A crash after attachment can
    // recover that same member without activating its Agent or resetting later configuration.
    if (!saved) await records.put(openRequestId, record)
    const existing = saved ? await this.header(sessionId) : undefined
    if (!existing) {
      check(false)
      if (record.created || workspace.sessionIds.includes(sessionId)) conflict(sessionId)
      const result = await this.commands.create({
        workspaceId, sessionId, ...(agentPreset === undefined ? {} : { agentPreset }),
      }, true)
      if (result.sessionId !== sessionId) conflict(sessionId)
    }
    check(true)
    const header = existing ?? this.ctx.sessions.get(sessionId)?.header
    if (!header || !this.matches(header, record, workspace)) conflict(sessionId)
    if (!record.created) {
      await this.commands.initializePreferences(sessionId, () => { check(true) }, existing !== undefined)
      const live = this.ctx.sessions.get(sessionId)
      if (live && !await this.ctx.sessions.flush(live)) {
        throw new RemoteError('gateway/internal', 'Could not confirm Session allocation persistence.', {})
      }
      check(true)
      await records.put(openRequestId, { ...record, created: { at: header.createdAt, preset: header.agentPreset ?? null } })
    }
    check(true)
    return { sessionId, replayed: existing !== undefined,
      ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }) }
  }

  private matches(header: SessionHeader, record: Receipt, workspace: Workspace): boolean {
    return header.id === record.sessionId && header.cwd === workspace.path && !header.isSeeded
      && header.origin === undefined && header.parentSession === undefined
      && (record.requestedPreset === null || record.requestedPreset === header.agentPreset)
      && (record.created === null || (record.created.at === header.createdAt
        && record.created.preset === (header.agentPreset ?? null)))
  }

  private async header(id: SessionId): Promise<SessionHeader | undefined> {
    try {
      using observation = await this.ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
      return observation.header
    } catch (error) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      throw error
    }
  }
}
