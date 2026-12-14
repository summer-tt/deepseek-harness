/** Launch the Desktop profile through the Web application and report its URL to Electron. */

import { delimiter, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { PluginOperationRunId } from '@deepseek-ai/dsh-plugin-manager/diagnostic'
import { formatFatalDiagnostic } from './fatal-diagnostic.ts'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type { DesktopHistoryVersionRange, DesktopHistoryVersionReceipt, HistoryChunkRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { localDragResource } from './file-drag.ts'

import { installDesktopUpdateTaskControl } from './update-tasks.ts'
import { installDesktopQuitInspection } from './quit-inspection.ts'
import { installPlatformSessionPublisher } from './platform-session.ts'
import { installOperationDiagnostics } from './operation-diagnostics.ts'

function chunkRequest(value: unknown): value is HistoryChunkRequest {
  if (typeof value !== 'object' || value === null || !('offset' in value)) return false
  const version = 'version' in value ? value.version : undefined
  return typeof value.offset === 'number' && Number.isSafeInteger(value.offset) && value.offset >= 0
    && (value.offset === 0 ? version === undefined : typeof version === 'string' && version.length > 0 && version.length <= 256)
}

async function main(): Promise<void> {
  const runId = randomUUID() as PluginOperationRunId
  if (process.connected) process.send?.({ type: 'starting', runId }, (error) => { if (error !== null) console.error(error) })
  const runtimeDir = process.argv[2] as string
  const projectDir = process.argv[3] as string
  // Set before the launch-environment snapshot and profile evaluation; empty means the payload sits beside the runtime directory.
  process.env.DSH_PRIMARY_RUNTIME = process.argv[4] || join(runtimeDir, '..', 'runtime', 'primary-runtime')
  const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const profile = loadProfileDirectory('dsh', projectDir, installAnchor)
  reportSkippedBundles('dsh', profile)
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
    ...(process.argv[5] === undefined ? {} : {
      packageManager: {
        command: process.execPath,
        args: ['--expose-internals', process.argv[5]],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
          PATH: `${process.argv[6] ?? ''}${delimiter}${process.env.PATH ?? ''}`,
        },
      },
    }),
  })
  let stopping: Promise<void> | undefined
  const dragReads = new Map<number, AbortController>()
  const dragTasks = new Set<Promise<void>>()
  const historyReads = new Map<number, AbortController>()
  const control: {
    updateTasks?: ReturnType<typeof installDesktopUpdateTaskControl>
    quitInspection?: ReturnType<typeof installDesktopQuitInspection>
    historyVersion?: ((id: SessionId, range?: DesktopHistoryVersionRange, knownHistoryVersion?: string) =>
      DesktopHistoryVersionReceipt | undefined) | undefined
  } = {}
  const send = (message: object): Promise<void> => new Promise((resolve, reject) => {
    if (!process.connected || process.send === undefined) { resolve(); return }
    process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
  })
  const stop = (): Promise<void> => stopping ??= (async () => {
    for (const abort of dragReads.values()) abort.abort()
    for (const abort of historyReads.values()) abort.abort()
    await Promise.allSettled(dragTasks)
    // Startup failure is reported by main; shutdown only owns a tree that booted.
    const running = await application.catch(() => undefined)
    await running?.shutdown.shutdown(0)
    await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
    // A handle a disposed plugin left open would otherwise keep the Host alive past the shell's graceful
    // deadline; a startup failure keeps its own diagnostic exit.
    if (running !== undefined) process.exit()
  })()
  process.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return
    if (message.type === 'shutdown') { void stop(); return }
    if (message.type === 'file-drag-cancel') {
      if ('requestId' in message && typeof message.requestId === 'number') dragReads.get(message.requestId)?.abort()
      return
    }
    if (message.type === 'file-drag-resource') {
      if (!('requestId' in message) || typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)
        || !('address' in message) || typeof message.address !== 'string') return
      const { requestId, address } = message
      const abort = new AbortController()
      dragReads.set(requestId, abort)
      const task = (async () => {
        try {
          if (stopping !== undefined) throw new Error('Host stopping')
          const { ctx } = await application
          const resource = await localDragResource(ctx, address, abort.signal)
          await send({ type: 'file-drag-resource', requestId, resource })
        } catch (error) {
          if (!abort.signal.aborted) console.error(error)
          await send({ type: 'file-drag-resource', requestId, resource: null, error: 'File drag resource unavailable' })
        } finally { dragReads.delete(requestId) }
      })().catch((error: unknown) => { console.error(error) })
      dragTasks.add(task)
      void task.finally(() => { dragTasks.delete(task) })
      return
    }
    if (message.type === 'relay-history-page-cancel') {
      if ('requestId' in message && typeof message.requestId === 'number') historyReads.get(message.requestId)?.abort()
      return
    }
    if (message.type === 'relay-history-page') {
      const value = message as Record<string, unknown>
      const { requestId, sessionId, beforeSeq, throughSeq, ifVersion, historyChunk } = value
      const scope = value.scope as Record<string, unknown> | undefined
      if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || historyReads.has(requestId)) return
      const read = async (): Promise<void> => {
        if (stopping !== undefined || historyReads.size >= 32 || typeof sessionId !== 'string'
          || sessionId.length === 0 || sessionId.length > 1024
          || typeof beforeSeq !== 'number' || !Number.isSafeInteger(beforeSeq) || beforeSeq <= 0
          || typeof throughSeq !== 'number' || !Number.isSafeInteger(throughSeq) || beforeSeq - 1 > throughSeq
          || typeof scope?.serverId !== 'string' || !/^[0-9a-f]{8}$/u.test(scope.serverId)
          || typeof scope.cacheEpoch !== 'string' || scope.cacheEpoch.length === 0 || scope.cacheEpoch.length > 256
          || typeof scope.cacheRevision !== 'number' || !Number.isSafeInteger(scope.cacheRevision) || scope.cacheRevision < 0
          || (historyChunk !== undefined && !chunkRequest(historyChunk))
          || (ifVersion !== undefined && (typeof ifVersion !== 'string' || ifVersion.length === 0 || ifVersion.length > 256))) {
          await send({ type: 'relay-history-page', requestId })
          return
        }
        const abort = new AbortController()
        historyReads.set(requestId, abort)
        try {
          const { ctx } = await application
          const grant = { serverId: scope.serverId, cacheEpoch: scope.cacheEpoch, cacheRevision: scope.cacheRevision }
          const history: Partial<SessionController> | undefined = ctx.get('sessionController')
          const page = await history?.readDesktopRelayPage?.(
            SessionId(sessionId), grant, throughSeq, beforeSeq, abort.signal, ifVersion, historyChunk,
          )
          if (!abort.signal.aborted) await send({ type: 'relay-history-page', requestId, page: page ?? null })
        } catch (error) {
          if (!abort.signal.aborted) {
            const changed = typeof error === 'object' && error !== null && 'code' in error && error.code === 'history-version-changed'
            await send({ type: 'relay-history-page', requestId, ...(changed ? { error: 'history-version-changed' } : {}) })
          }
        } finally { historyReads.delete(requestId) }
      }
      void read().catch((error: unknown) => { console.error(error) })
      return
    }
    if (message.type === 'history-version') {
      if (!('requestId' in message) || typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)
        || !('sessionId' in message) || typeof message.sessionId !== 'string' || message.sessionId.length === 0) return
      const hasRange = 'startSeq' in message || 'endSeq' in message
      const id = SessionId(message.sessionId)
      const known = 'knownHistoryVersion' in message ? message.knownHistoryVersion : undefined
      const chunk = 'historyChunk' in message ? message.historyChunk : undefined
      const range = 'startSeq' in message && typeof message.startSeq === 'number' && 'endSeq' in message && typeof message.endSeq === 'number'
        && (chunk === undefined || chunkRequest(chunk))
        ? { startSeq: message.startSeq, endSeq: message.endSeq, ...(chunk === undefined ? {} : { historyChunk: chunk }) } : undefined
      const receipt = stopping === undefined && ((!hasRange && chunk === undefined) || range !== undefined)
        && (known === undefined || (typeof known === 'string' && known.length > 0 && known.length <= 256))
        ? control.historyVersion?.(id, range, known) : undefined
      void send({ type: 'history-version', requestId: message.requestId, ...receipt ?? { version: null } })
        .catch((error: unknown) => { console.error(error) })
      return
    }
    if (message.type === 'quit-inspection') {
      if (!('requestId' in message) || !Number.isSafeInteger(message.requestId)) return
      const requestId = message.requestId
      void (async () => {
        try {
          if (stopping !== undefined || control.quitInspection === undefined) throw new Error('desktop quit: Host is unavailable')
          const inspection = await control.quitInspection()
          await send({ type: 'quit-inspection', requestId, ...inspection })
        } catch (error) {
          // The shell treats an unknown state as interruptible work and asks before quitting.
          await send({ type: 'quit-inspection', requestId, activeTasks: true, scheduledTasks: false,
            error: error instanceof Error ? error.message : String(error) })
        }
      })().catch((error: unknown) => { console.error(error) })
      return
    }
    if (message.type !== 'update-tasks' || !('requestId' in message) || !Number.isSafeInteger(message.requestId)
      || !('action' in message) || !['inspect', 'lock', 'unlock'].includes(String(message.action))) return
    void (async () => {
      try {
        if (stopping !== undefined || control.updateTasks === undefined) throw new Error('desktop update: Host is unavailable')
        const active = await control.updateTasks(message.action as 'inspect' | 'lock' | 'unlock')
        await send({ type: 'update-tasks', requestId: message.requestId, active })
      } catch (error) {
        await send({ type: 'update-tasks', requestId: message.requestId, active: true,
          error: error instanceof Error ? error.message : String(error) })
      }
    })().catch((error: unknown) => { console.error(error) })
  })
  process.once('disconnect', () => { void stop() })
  const { ctx } = await application
  installOperationDiagnostics(ctx, record => send({ type: 'plugin-operation', record }), 32, runId)
  control.updateTasks = installDesktopUpdateTaskControl(ctx)
  control.quitInspection = installDesktopQuitInspection(ctx)
  installPlatformSessionPublisher(ctx, (session) => {
    if (process.connected) process.send?.({ type: 'platform-session', session })
  })
  const peer = ctx.connection.browserPeer
  const history: Partial<SessionController> | undefined = ctx.get('sessionController')
  control.historyVersion = history?.registerDesktopHistory?.(peer, (sessionId) => {
    void send({ type: 'history-version-revoked', sessionId }).catch((error: unknown) => { console.error(error) })
  })
  history?.registerDesktopRelayHistory?.((sessionId, scope) => {
    void send({ type: 'history-version-revoked', sessionId, scope }).catch((error: unknown) => { console.error(error) })
  })
  const url = ctx.connection.authenticatedUrl(`${ctx.webServer.protocol}//127.0.0.1:${String(ctx.webServer.port)}`)
  if (process.connected) process.send?.({ type: 'ready', url, historyOwner: peer.id,
    ...(control.historyVersion === undefined ? {} : { supportsHistoryVersion: true }),
    injections: ctx.webServer.collectIndexInjections(peer) }, (error) => { if (error !== null) console.error(error) })
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    // The shell receives the complete inspected error here, not through stderr:
    // stderr bytes and this IPC message race, and the shell reports the first
    // failure it sees.
    const diagnostic = formatFatalDiagnostic(error)
    if (process.connected) process.send?.({ type: 'fatal', message, diagnostic }, (error) => { if (error !== null) console.error(error) })
    console.error(error)
    process.exitCode = 1
    if (process.connected) process.disconnect()
  })
}
