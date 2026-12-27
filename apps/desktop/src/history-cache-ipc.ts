/** Validation and document lifecycle for the desktop history cache IPC. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { z } from 'zod'
import {
  DESKTOP_HISTORY_PAGE_SIZE, DESKTOP_WARM_OPENING_RECORDS, type DesktopHistoryScope,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress, SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'
import { DesktopHistoryPool } from './history-cache.ts'
import type { HistoryDocumentAckWait } from './history-document-ack.ts'
import { HistoryDocumentPort } from './history-document-port.ts'
import { historyFields, readWindow } from './history-cache-validation.ts'
import { DESKTOP_IPC } from './ipc.ts'
import type { DesktopProductWindows } from './product-windows.ts'

const { epoch, seq, id, serverId, scope } = historyFields
const route = z.object({ serverId, routeEpoch: epoch, available: z.boolean(), cacheEpoch: epoch.optional(),
  cacheRevision: seq.optional(), revokedCacheEpoch: epoch.optional(), historyPageVersion: z.literal(4).optional() })
const address = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: id }),
  z.object({ kind: z.literal('subagent'), parentSessionId: id, childSessionId: id, mode: z.enum(['one-shot', 'continuable', 'unknown']) }),
]) satisfies z.ZodType<SessionAddress>
const allocation = z.object({ address, scope: scope.optional(), estimatedBytes: seq.min(1) })
const page = z.object({ historyVersion: epoch, beforeSeq: seq.min(1), throughSeq: seq, minMessages: seq.min(1),
  minTurns: seq.min(1), maxMessages: seq.min(1) })
  .refine(value => value.minMessages <= value.maxMessages && value.beforeSeq - 1 <= value.throughSeq)
const interval = z.object({ historyVersion: epoch, startSeq: seq, endSeq: seq.min(1) })
const range = interval.refine(({ startSeq, endSeq }) =>
  endSeq > startSeq && Math.floor(startSeq / DESKTOP_HISTORY_PAGE_SIZE) === Math.floor((endSeq - 1) / DESKTOP_HISTORY_PAGE_SIZE))
const seek = interval.refine(({ startSeq, endSeq }) => endSeq > startSeq)
const relaySeek = z.object({ startSeq: seq, endSeq: seq.min(1), throughSeq: seq, historyVersion: epoch.optional() })
  .refine(({ startSeq, endSeq, throughSeq }) => endSeq > startSeq && endSeq - 1 <= throughSeq)
const opening = interval
  .refine(({ startSeq, endSeq }) => endSeq > startSeq && endSeq - startSeq <= DESKTOP_WARM_OPENING_RECORDS)
const budget = z.object({ historyCacheSessionMiB: seq, historyCachePageMiB: seq })

/**
 * @param windows Product window registry.
 * @param available Whether this workspace accepts cache requests.
 * @param retirement Optional Main publication coordinator.
 * @returns The Host-scoped pool.
 */
export function installDesktopHistoryCache(
  windows: DesktopProductWindows, available: () => boolean,
  retirement?: {
    attach(client: object, port: HistoryDocumentPort): void
    detach(port: HistoryDocumentPort): void
    acknowledge(port: HistoryDocumentPort, wait: HistoryDocumentAckWait): void
    scope(wait: HistoryDocumentAckWait): DesktopHistoryScope | undefined
    admit?(client: object, address: SessionAddress, scope?: DesktopHistoryScope): boolean
    publishedSessions?(scope: DesktopHistoryScope): readonly SessionHistoryInvalidation['sessionId'][]
    retire?(id: SessionHistoryInvalidation['sessionId'], signal?: AbortSignal, scope?: DesktopHistoryScope): { dispatched: ReadonlySet<object> }
  },
): DesktopHistoryPool {
  const documents = new WeakMap<WebContents, object>()
  const ports = new WeakMap<WebContents, HistoryDocumentPort>()
  const pool = new DesktopHistoryPool((notice, addressed) => {
    for (const window of windows.all()) {
      // A previous delivery can close another window in this snapshot.
      if (window.isDestroyed()) continue
      let contents: WebContents | undefined
      try {
        contents = window.webContents
        const client = documents.get(contents)
        if (client === undefined || contents.isDestroyed()) continue
        const port = ports.get(contents)
        if (port !== undefined && addressed?.has(port)) continue
        if (windows.sender({ sender: contents, senderFrame: contents.mainFrame }) !== window) continue
        if (documents.get(contents) === client && !contents.isDestroyed()) contents.send(DESKTOP_IPC.historyNotice, notice)
      } catch (error) {
        // Electron can tear down the native object during frame lookup or send.
        if (!(error instanceof TypeError && error.message === 'Object has been destroyed'
          && (window.isDestroyed() || contents?.isDestroyed()))) throw error
      }
    }
  }, retirement?.admit === undefined ? undefined
    : (client, address, _version, scope) => retirement.admit?.(client, address, scope) === true,
  retirement?.retire === undefined ? undefined : (id, scope) => retirement.retire?.(id, undefined, scope).dispatched ?? new Set(),
  retirement?.publishedSessions?.bind(retirement))
  function document(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): object {
    if (windows.sender(event) === undefined || !available()) throw new HarnessError('Desktop history cache is unavailable', 'DESKTOP_HISTORY_UNAVAILABLE')
    const contents = event.sender
    const existing = documents.get(contents)
    if (existing !== undefined) return existing
    const client = {}
    documents.set(contents, client)
    const detach = (): void => {
      // Both port retirement and pool.detach can publish synchronously.
      if (documents.get(contents) !== client) return
      documents.delete(contents)
      contents.off('did-start-navigation', navigation)
      contents.off('render-process-gone', detach)
      contents.off('destroyed', detach)
      try { ports.get(contents)?.close() } finally { pool.detach(client) }
    }
    const navigation = ({ isMainFrame, isSameDocument }: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (isMainFrame && !isSameDocument) detach()
    }
    contents.on('did-start-navigation', navigation)
    contents.once('render-process-gone', detach)
    contents.once('destroyed', detach)
    return client
  }
  ipcMain.on(DESKTOP_IPC.historyDocumentPort, (event) => {
    const [port] = event.ports
    if (event.ports.length !== 1 || port === undefined || retirement === undefined
      || windows.sender(event) === undefined || !available() || ports.has(event.sender)) {
      for (const rejected of event.ports) rejected.close()
      return
    }
    const { sender } = event
    const client = document(event)
    const channel = new HistoryDocumentPort(port, (wait) => {
      if (ports.get(sender) === channel && windows.sender(event) !== undefined && available()) retirement.acknowledge(channel, wait)
    }, () => {
      if (ports.get(sender) === channel) ports.delete(sender)
      retirement.detach(channel)
    }, wait => retirement.scope(wait))
    ports.set(sender, channel)
    retirement.attach(client, channel)
  })
  ipcMain.handle(DESKTOP_IPC.historyRequest, (event, command: unknown, a: unknown, b: unknown, c: unknown) => {
    const client = document(event)
    switch (command) {
      case 'withdraw':
        pool.withdraw(client)
        return
      case 'owner': return pool.authorize(client, epoch.parse(a))
      case 'route': {
        const { cacheEpoch, cacheRevision, revokedCacheEpoch, historyPageVersion, ...value } = route.parse(a)
        pool.route(client, { ...value, ...(cacheEpoch === undefined ? {} : { cacheEpoch }),
          ...(cacheRevision === undefined ? {} : { cacheRevision }), ...(revokedCacheEpoch === undefined ? {} : { revokedCacheEpoch }),
          ...(historyPageVersion === undefined ? {} : { historyPageVersion }) })
        return
      }
      case 'open': return pool.open(client, address.parse(a), scope.optional().parse(b))
      case 'release':
        pool.release(client, seq.parse(a), readWindow(b), z.boolean().parse(c))
        return
      case 'retain': return pool.retain(client, seq.parse(a), range.parse(b))
      case 'adopt':
        pool.adopt(client, seq.parse(a), opening.parse(b))
        return
      case 'preview': {
        const ticket = seq.parse(a)
        return pool.transfers.start(client, ticket, () => Promise.resolve(pool.preview(client, ticket)))
      }
      case 'candidate': return pool.candidate(client, seq.parse(a))
      case 'verify': return pool.verify(client, seq.parse(a), opening.parse(b))
      case 'page': {
        const ticket = seq.parse(a)
        const request = page.parse(b)
        return pool.transfers.start(client, ticket, () => pool.page(client, ticket, request))
      }
      case 'seek': {
        const ticket = seq.parse(a)
        const request = seek.parse(b)
        return pool.transfers.start(client, ticket, () => pool.seekBlocks(client, ticket, request))
      }
      case 'relaySeek':
      case 'relayWarm': {
        const ticket = seq.parse(a)
        const { historyVersion, ...request } = relaySeek.parse(b)
        if (command === 'relayWarm') {
          return pool.relayWarm(client, ticket, { ...request, ...(historyVersion === undefined ? {} : { historyVersion }) })
        }
        return pool.transfers.start(client, ticket, signal => pool.relayBlocks(client, ticket, request, undefined, signal))
      }
      case 'continueRead': return pool.transfers.pull(client, seq.parse(a), seq.parse(b), seq.parse(c))
      case 'cancelRead':
        pool.transfers.cancel(client, seq.parse(a), seq.parse(b))
        return
      case 'revoke':
        pool.revoke(client, id.parse(a), scope.optional().parse(b))
        return
      case 'budget': {
        const value = budget.parse(a)
        pool.budget(client, value.historyCacheSessionMiB, value.historyCachePageMiB, seq.parse(b))
        return
      }
      case 'renderer': {
        if (a === undefined) return pool.renderer(client, undefined)
        const report = allocation.parse(a)
        return pool.renderer(client, { address: report.address, estimatedBytes: report.estimatedBytes,
          ...(report.scope === undefined ? {} : { scope: report.scope }) })
      }
      case 'usage': return pool.usage(client)
      default: throw new HarnessError('Unknown Desktop history cache operation', 'DESKTOP_HISTORY_COMMAND_UNKNOWN')
    }
  })
  return pool
}
