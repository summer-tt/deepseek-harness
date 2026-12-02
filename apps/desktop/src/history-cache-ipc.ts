/** Validation and document lifecycle for the desktop history cache IPC. */
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { z } from 'zod'
import {
  MAX_HISTORY_CACHE_RECORDS, type DesktopHistoryScope, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress, SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'
import { DesktopHistoryPool } from './history-cache.ts'
import { DESKTOP_IPC } from './ipc.ts'
import type { DesktopProductWindows } from './product-windows.ts'

const epoch = z.string().min(1).max(256)
const seq = z.number().int().min(0)
const id = z.string().min(1).max(1024).transform(value => value as SessionHistoryInvalidation['sessionId'])
const serverId = z.string().regex(/^[0-9a-f]{8}$/u)
const scope = z.object({ serverId, cacheEpoch: epoch, cacheRevision: seq }) satisfies z.ZodType<DesktopHistoryScope>
const route = z.object({ serverId, routeEpoch: epoch, available: z.boolean(), cacheEpoch: epoch.optional(),
  cacheRevision: seq.optional(), revokedCacheEpoch: epoch.optional() })
const address = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: id }),
  z.object({ kind: z.literal('subagent'), parentSessionId: id, childSessionId: id, mode: z.enum(['one-shot', 'continuable', 'unknown']) }),
]) satisfies z.ZodType<SessionAddress>
const header = z.object({ version: seq, id, createdAt: seq, isSeeded: z.boolean(), cwd: z.string().optional(),
  parentSession: id.optional(), origin: z.literal('subagent').optional(), delegationDepth: seq.optional(), agentPreset: z.string().optional() })
const entry = z.strictObject({ type: z.literal('event'), event: z.strictObject({
  type: z.string().min(1), seq, time: z.number().int(), data: z.unknown().refine(value => value !== undefined),
  ignorable: z.literal(true).optional(), sourceEventSeqs: z.unknown().optional(), surfaceOp: z.unknown().optional(),
}) })
const window = z.object({ header, entries: z.array(entry).max(MAX_HISTORY_CACHE_RECORDS), hasMore: z.boolean() })
const budget = z.object({ historyCacheSessionMiB: seq, historyCachePageMiB: seq })

function readWindow(input: unknown): DesktopHistoryWindow | undefined {
  if (input === undefined) return undefined
  const value = window.parse(input)
  const start = value.entries[0]?.event.seq ?? 0
  if (value.hasMore !== (start > 0) || value.entries.some(({ event }, index) => event.seq !== start + index
    || event.type === 'assistant/live-chunk')) throw new Error('Invalid Desktop history range')
  // The product Client validates event-specific payloads before accepting a follow baseline.
  return value as DesktopHistoryWindow
}

/**
 * @param windows Product window registry.
 * @param available Whether this workspace accepts cache requests.
 * @returns The Host-scoped pool.
 */
export function installDesktopHistoryCache(windows: DesktopProductWindows, available: () => boolean): DesktopHistoryPool {
  const documents = new WeakMap<WebContents, object>()
  const pool = new DesktopHistoryPool((notice) => {
    for (const window of windows.all()) {
      const contents = window.webContents
      if (documents.has(contents) && windows.sender({ sender: contents, senderFrame: contents.mainFrame }) !== undefined) {
        contents.send(DESKTOP_IPC.historyNotice, notice)
      }
    }
  })
  function document(event: IpcMainInvokeEvent): object {
    if (windows.sender(event) === undefined || !available()) throw new Error('Desktop history cache is unavailable')
    const contents = event.sender
    const existing = documents.get(contents)
    if (existing !== undefined) return existing
    const client = {}
    documents.set(contents, client)
    const detach = (): void => {
      pool.detach(client)
      documents.delete(contents)
      contents.off('did-start-navigation', navigation)
      contents.off('render-process-gone', detach)
      contents.off('destroyed', detach)
    }
    const navigation = ({ isMainFrame, isSameDocument }: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (isMainFrame && !isSameDocument) detach()
    }
    contents.on('did-start-navigation', navigation)
    contents.once('render-process-gone', detach)
    contents.once('destroyed', detach)
    return client
  }
  ipcMain.handle(DESKTOP_IPC.historyRequest, (event, command: unknown, a: unknown, b: unknown, c: unknown) => {
    const client = document(event)
    switch (command) {
      case 'withdraw':
        pool.withdraw(client)
        return
      case 'owner': return pool.authorize(client, epoch.parse(a))
      case 'route': {
        const { cacheEpoch, cacheRevision, revokedCacheEpoch, ...value } = route.parse(a)
        pool.route(client, { ...value, ...(cacheEpoch === undefined ? {} : { cacheEpoch }),
          ...(cacheRevision === undefined ? {} : { cacheRevision }), ...(revokedCacheEpoch === undefined ? {} : { revokedCacheEpoch }) })
        return
      }
      case 'open': return pool.open(client, address.parse(a), scope.optional().parse(b))
      case 'release':
        pool.release(client, seq.parse(a), readWindow(b), z.boolean().parse(c))
        return
      case 'revoke':
        pool.revoke(client, id.parse(a), scope.optional().parse(b))
        return
      case 'budget': {
        const value = budget.parse(a)
        pool.budget(client, value.historyCacheSessionMiB, value.historyCachePageMiB, seq.parse(b))
        return
      }
      case 'usage': return pool.usage(client)
      default: throw new Error('Unknown Desktop history cache operation')
    }
  })
  return pool
}
