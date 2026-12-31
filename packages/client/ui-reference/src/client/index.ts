/**
 * Unified Web `@` reference source. File and session discovery run through
 * the cancellable generated Remote namespaces in parallel with deterministic
 * ordering and labels.
 * Candidate requests retain an existing Client Session through completion
 * and wait for its initial history open to succeed before contacting the Host.
 *
 * Rows carry only what distinguishes them: a file names its parent directory
 * (nothing at the workspace root), a directory listing names none because its
 * breadcrumb already does, and a session names its workspace only when that
 * workspace is not the current one or titles collide. A session is dated from the Host session
 * list, so the `@` menu and the session list never disagree about its age.
 *
 * A file or folder mention in sent text renders as a chip only after the
 * Session's filesystem confirms the path exists; picking a listed candidate
 * confirms it, and any other mention stays original text until a Host stat
 * answers.
 *
 * @module @deepseek-ai/dsh-client-ui-reference/client
 */
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import { sessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { UserTextNodeProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  FileReference, FolderReference, type FileReferenceInjected, type PathPresenceInjected,
} from './FileReference.tsx'
import { createPathPresence, type MentionSessionId } from './path-presence.ts'
import { fileReferenceRule, folderReferenceRule, mentionPath } from './user-text-rules.ts'
import { crossHostReference, sessionRoute } from './session-target.ts'
import { formatSessionIdentityMention, formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference/grammar'
import {
  createTitleRanker,
  isSessionSearchPolicy,
  matchSessionCandidates,
  TextSearchIndex,
  type ReferenceSearchPolicy,
  type ReferenceSearchPolicyRequest,
  type SearchKeys,
  type SessionSearchFields,
  type SessionSearchHit,
  type SessionSearchPolicy,
} from '@deepseek-ai/dsh-util-text-search'
export type {} from './user-text-rules.ts'
import type {
  ClientSessionContext, InputTriggerCrumb, InputTriggerServiceContract, InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import type { SessionReferenceCandidate, SessionReferenceMentionCandidate } from '@deepseek-ai/dsh-session-reference/types'
import { abbreviateHomePath, fileAddressFor, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { en, ja, es, fr, de, ru, pt, NS, zh, type ReferenceKey } from './locales.ts'
import { registerReferenceMenu } from './context-menu.ts'
import { registerSessionDrop } from './session-drop.ts'
import { candidateDescriptionOf, type CandidateDescription } from './candidate-description.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    zenSessionTargets?: {
      locate(composerId: string, targetId: string): string | undefined
      hostLabel(sessionId: string): string
      refresh(): Promise<void>
    }
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** File and Session candidates waiting for initial history and their RPC results. */
    referenceCandidates: unknown
  }
}

const SESSION_SEARCH_POLICY_LIMIT = 1024

interface ClientRankedHit extends SessionSearchHit<SessionReferenceCandidate> {
  readonly foreign: boolean
  readonly updated: number
}

function sessionSearchPolicyOf(
  ctx: ClientContext,
  request: ReferenceSearchPolicyRequest,
): SessionSearchPolicy | undefined {
  let selected: ReferenceSearchPolicy | undefined
  try {
    selected = ctx.bail('reference/search-policy', request)
  } catch (_error: unknown) {
    ctx.logger.warn('ui-reference: reference search policy failed; using native search')
    return undefined
  }
  return isSessionSearchPolicy(selected) ? selected : undefined
}

/** Required services: the trigger registry, the Remote namespaces, and the copy. */
export const inject = [
  'inputTriggers', 'locale', 'sessions', 'remote', 'remote.fileReferences',
  'remote.sessionReferenceResolver', 'remote.workspaceFiles', 'sidebarRight', 'slots', 'uiConversation', 'workspaces',
]

/**
 * Register the combined `@file` / `@session` source and independent file/folder text providers.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-reference: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.inject(['contextMenus', 'conversation'], (menuCtx) => { registerReferenceMenu(menuCtx, t) })
  ctx.inject(['conversation'], (dropCtx) => { registerSessionDrop(dropCtx, t) })
  const sessions = ctx.get('sessions') as ISessions
  const presence = createPathPresence((sessionId, path, signal) => ctx.remote.workspaceFiles.stat(sessionId, path, signal))
  ctx.effect(() => () => { presence.dispose() }, 'ui-reference: mention path stats')
  const presenceFor = (sessionId: MentionSessionId): PathPresenceInjected => ({
    keyedHooks: { pathPresence: path => presence.source(sessionId, path) },
  })
  ctx.uiConversation.userText.register(fileReferenceRule)
  ctx.uiConversation.userText.register(folderReferenceRule)
  ctx.slots.inject('conversation.user.text.node', function* () {
    yield ctx.slots.register({
      name: 'conversation.user.text.node', key: 'file', priority: 100, locale: NS,
      inject: (sessionId: UserTextNodeProps<'file'>['sessionId']): FileReferenceInjected => ({
        ...presenceFor(sessionId),
        resolveFilePath: path => resolveWorkspacePath(sessionDirectory(sessions, sessionId), path),
        openFile: (path) => {
          ctx.sidebarRight.openResource(fileAddressFor(sessionId, sessionDirectory(sessions, sessionId), path))
        },
      }),
    }, FileReference)
    yield ctx.slots.register({
      name: 'conversation.user.text.node', key: 'folder', priority: 100, inject: presenceFor,
    }, FolderReference)
  })
  // A changing search token filters the current catalog. Share discovery across
  // successive keystrokes, but always republish from the live session store.
  let discovery: { sessionId: string; started: number; sessions: Promise<void>; hosts: Promise<void> | undefined } | undefined
  let catalogIndex: TextSearchIndex<SessionReferenceCandidate> | undefined
  const searchPolicyOwner: object = {}
  const source: InputTriggerSource = {
    trigger: '@',
    name: 'reference',
    supportsReferenceScope: true,
    showGroupTitle: false,
    async candidates(session: ClientSessionContext, { query, quoted, drilled, signal, publish, referenceScope, doubleAt }) {
      if (sessions.binding(session.sessionId) === undefined) {
        throw new Error(`reference candidates require a retained session "${session.sessionId}"`)
      }
      const filesOnly = quoted === true || referenceScope === 'files'
      const sessionsOnly = !filesOnly && referenceScope === 'sessions'
      const formatMention = doubleAt ? formatSessionReferenceMention : formatSessionIdentityMention
      const catalogQuery = sessionsOnly || (!filesOnly && query !== '~' && !/[\\/]/u.test(query))
      const sessionQuery = query.trim().replace(/\s+/gu, ' ')
      const rank = catalogQuery && sessionQuery ? createTitleRanker(sessionQuery) : undefined
      const route = sessionRoute(session.sessionId)
      const peerTargets = ctx.get('zenSessionTargets')
      const rows = (fileItems: readonly FileReferenceCandidate[], sessionItems: readonly SessionReferenceMentionCandidate[]) => {
        const withLocation = crumbsFor(query, quoted === true, drilled, t) === undefined
        const now = Date.now()
        const home = ctx.remote.$host.home
        const listed = sessions.list.getSnapshot().byId
        const titles = new Map<string, number>()
        const suffixes = new Map<string, number>()
        for (const item of sessionItems) {
          const title = item.displayTitle ?? item.label
          const suffix = item.sessionId.slice(-8)
          titles.set(title, (titles.get(title) ?? 0) + 1)
          suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1)
        }
        const sessionRows = sessionItems.map((candidate) => {
          const summary = listed[candidate.sessionId]
          const child = summary?.origin === 'subagent' && summary.parentId === session.sessionId
          const otherHost = sessionRoute(candidate.sessionId) !== route
          const title = candidate.displayTitle ?? candidate.label
          const suffix = candidate.sessionId.slice(-8)
          const hint = titles.get(title) === 1 ? undefined : suffixes.get(suffix) === 1 ? suffix : candidate.sessionId
          const side = summary?.origin === 'side'
          let parentTitle: string | undefined
          if (side && summary.parentId !== undefined) {
            const title = listed[summary.parentId]?.title?.trim()
            if (title !== undefined && title !== '') parentTitle = title
          }
          const description = candidateDescriptionOf(ctx, {
            ...(summary?.origin === undefined ? {} : { origin: summary.origin }),
            ...(parentTitle === undefined ? {} : { parentTitle }),
          })
          const row = sessionCandidate(candidate, title,
            summary?.updatedAt ?? candidate.createdAt, now, home,
            t(child ? 'section.subagents' : 'section.sessions'), t, hint, doubleAt === true,
            description,
            otherHost ? peerTargets?.hostLabel(candidate.sessionId) ?? sessionRoute(candidate.sessionId) ?? 'Local' : undefined)
          return { child, row }
        })
        return [
          ...fileItems.flatMap(candidate => fileCandidate(candidate, quoted === true, withLocation, t)),
          ...sessionRows.filter(item => item.child).map(item => item.row),
          ...sessionRows.filter(item => !item.child).map(item => item.row),
        ]
      }
      let activeSessionPolicy: SessionSearchPolicy | undefined
      if (!filesOnly && !signal.aborted) {
        activeSessionPolicy = sessionSearchPolicyOf(ctx, {
          kind: 'session',
          query: sessionQuery,
          owner: searchPolicyOwner,
          limit: SESSION_SEARCH_POLICY_LIMIT,
        })
      }
      let fileItems: readonly FileReferenceCandidate[] = []
      let nativeSessions: readonly SessionReferenceMentionCandidate[] | undefined
      let replyIndex: TextSearchIndex<SessionReferenceCandidate> | undefined
      const currentRows = () => {
        if (signal.aborted) return []
        const workspace = ctx.workspaces.list.getSnapshot()
        if (workspace.phase === 'pending') return rows(fileItems, [])
        if (!catalogQuery && !nativeSessions?.length) return rows(fileItems, [])
        const archived = new Set<string>(workspace.archivedSessionIds)
        const { ids, byId, projectionsBySession } = sessions.list.getSnapshot()
        const target = byId[session.sessionId]
        const catalog = projectionsBySession[session.sessionId]?.values.subagentCatalog ?? target?.projectionValues?.subagentCatalog ?? []
        const children = new Map(catalog.filter(entry => entry.mode !== 'external').map(entry => [entry.id, entry]))
        const childLabel = (id: SessionReferenceMentionCandidate['sessionId'], candidate?: SessionReferenceMentionCandidate) => {
          const child = children.get(id)
          const name = child?.mode === 'continuable' ? child.name?.trim() : undefined
          // A legacy resolver can supply a task in displayTitle but repeat the inherited title in label.
          const resolved = candidate?.displayTitle?.trim()
          const task = child?.label?.trim() || byId[id]?.projectionValues?.subagent?.label?.trim()
          if (task || name) return [task, name].filter(Boolean).join(' · ')
          if (resolved && resolved !== candidate?.label && resolved !== byId[id]?.title && resolved !== target?.title) return resolved
          return id
        }
        const seen = new Set<string>()
        const eligible = (id: SessionReferenceMentionCandidate['sessionId'], otherHost: boolean) => {
          const row = byId[id]
          return id !== session.sessionId && !row?.blank && !archived.has(id) && !seen.has(id)
            && (row?.origin !== 'subagent' || (!otherHost && row.parentId === session.sessionId))
        }
        const searchFields = (candidate: SessionReferenceCandidate): SessionSearchFields => {
          const { sessionId, label, displayTitle = label, cwd } = candidate
          const row = byId[sessionId]
          const child = row?.origin === 'subagent'
          const host = sessionRoute(sessionId) === route ? undefined : peerTargets?.hostLabel(sessionId)
          const title = displayTitle === sessionId ? undefined : displayTitle
          // An untitled catalog row can display its directory name. Host mentions
          // and child labels already carry the resolver's own display text.
          const hasTitle = child || 'mention' in candidate || Boolean(row?.title?.trim())
          const fields: SessionSearchFields = {
            rankText: displayTitle,
            fuzzy: [title, host],
            substring: [sessionId, child ? undefined : cwd, title?.replace(/\s+/gu, '')],
          }
          if (hasTitle && title !== undefined) return { ...fields, title }
          return fields
        }
        const keys = (candidate: SessionReferenceCandidate): SearchKeys => {
          const { fuzzy, substring } = searchFields(candidate)
          return { fuzzy, substring }
        }
        const native = nativeSessions?.flatMap((candidate) => {
          const id = candidate.sessionId
          if (sessionRoute(id) !== route || !eligible(id, false)) return []
          const row = byId[id]
          if (route !== undefined && !row) return []
          seen.add(id)
          const child = row?.origin === 'subagent'
          if (doubleAt && !child) return [candidate]
          const displayTitle = child ? childLabel(id, candidate) : candidate.displayTitle ?? candidate.label
          const mention = formatMention({ label: displayTitle, sessionId: id })
          return [{ ...candidate, displayTitle, mention }]
        })
        const choices: SessionReferenceCandidate[] = []
        for (const id of catalogQuery ? ids : []) {
          const row = byId[id]
          const foreign = sessionRoute(id) !== route
          if (!row || (!foreign && native !== undefined) || !eligible(id, foreign)) continue
          const label = row.origin === 'subagent' ? childLabel(id) : row.displayTitle.trim() || row.title?.trim() || id
          seen.add(id)
          choices.push({
            sessionId: id, label, createdAt: row.updatedAt,
            ...row.cwd === undefined ? {} : { cwd: row.cwd },
            sameWorkspace: !foreign && row.cwd !== undefined && row.cwd === target?.cwd,
          })
        }
        // Reuse prepared titles across publications without replacing the next keystroke's
        // full catalog with a limited Host reply.
        const items = native === undefined ? choices : choices.concat(native)
        const resolved = new Map(native?.map(item => [item.sessionId, item]))
        let hits: SessionSearchHit<SessionReferenceCandidate>[] | undefined
        if (activeSessionPolicy !== undefined) {
          try {
            hits = matchSessionCandidates(items, activeSessionPolicy, searchFields)
          } catch (_error: unknown) {
            signal.throwIfAborted()
            activeSessionPolicy = undefined
            ctx.logger.warn('ui-reference: reference search policy failed; using native search')
          }
        }
        if (hits === undefined) {
          const index = (replyIndex ?? catalogIndex)?.update(items, keys) ?? new TextSearchIndex(items, keys)
          if (native === undefined) catalogIndex = index
          else replyIndex = index
          hits = index.searchTitles(sessionQuery).map(({ item, skipped }): SessionSearchHit<SessionReferenceCandidate> => ({
            item,
            skipped,
            rank: rank?.(item.displayTitle ?? item.label) ?? 0,
            score: 0,
          }))
        }
        // Filter legacy inherited child titles. Only resolved native rows may
        // survive a successful Host reply, even if its list was empty.
        if (!catalogQuery) {
          const matched = new Set(hits.map(hit => hit.item))
          return rows(fileItems, [...resolved.values()].filter(item => matched.has(item)))
        }
        const ranked: ClientRankedHit[] = hits.map(hit => ({
          ...hit,
          foreign: sessionRoute(hit.item.sessionId) !== route,
          updated: byId[hit.item.sessionId]?.updatedAt ?? hit.item.createdAt,
        }))
        ranked.sort((a, b) => Number(a.skipped) - Number(b.skipped)
          || a.rank - b.rank
          || (rank ? b.updated - a.updated : 0)
          || Number(a.foreign) - Number(b.foreign)
          || (native === undefined ? Number(b.item.sameWorkspace) - Number(a.item.sameWorkspace) : 0)
          || (!rank && (native === undefined || a.foreign) ? b.updated - a.updated : 0)
          || b.score - a.score)
        let peers = 0
        let local = 0
        const results: SessionReferenceMentionCandidate[] = []
        for (const { item, foreign } of ranked) {
          const reply = resolved.get(item.sessionId)
          if (reply) results.push(reply)
          else if ((foreign ? peers++ : local++) < 50) {
            results.push({ ...item, mention: foreign ? '' : formatMention(item) })
          }
        }
        return rows(fileItems, results)
      }
      const publishCurrent = () => {
        if (!signal.aborted) publish?.(currentRows())
      }
      if (catalogQuery) publishCurrent()
      const needsCatalog = catalogQuery && (peerTargets !== undefined || route !== undefined
        || sessions.list.getSnapshot().ids.some(id => sessionRoute(id) !== undefined))
      const now = Date.now()
      if (!needsCatalog) discovery = undefined
      else if (!discovery || discovery.sessionId !== session.sessionId || !query
        || now < discovery.started || now - discovery.started >= 30_000) {
        discovery = { sessionId: session.sessionId, started: now, sessions: sessions.refresh(), hosts: peerTargets?.refresh() }
      }
      const refreshingCatalog = discovery && Promise.allSettled([
        discovery.sessions.then(publishCurrent), discovery.hosts?.then(publishCurrent),
      ])
      await sessions.using(
        session.sessionId,
        { source: 'referenceCandidates', signal },
        async (reference) => {
          signal.throwIfAborted()
          const state = reference.binding.session.getSnapshot()
          if (state.openState !== 'open') {
            throw state.openError ?? new Error(`session "${session.sessionId}" is not open`)
          }
          const fileLookup = sessionsOnly ? undefined : ctx.remote.fileReferences.list(session.sessionId, query, signal)
            .then((result) => {
              if (result.ok) fileItems = result.value
              publishCurrent()
            }, () => {})
          const sessionLookup = filesOnly ? undefined
            : ctx.remote.sessionReferenceResolver.candidates(session.sessionId, sessionQuery, signal)
              .then((result) => {
                if (result.ok) nativeSessions = result.value
                else if (['remote-access/denied', 'session/not-found', 'subagent/not-found', 'subagent/unauthorized',
                  'unshared', 'not-shared'].includes(result.error.code)) nativeSessions = []
                publishCurrent()
              }, () => {})
          await Promise.all([fileLookup, sessionLookup])
        },
      )
      if (signal.aborted) return []
      if (refreshingCatalog !== undefined) await refreshingCatalog
      return currentRows()
    },
    header(_session: ClientSessionContext, req) {
      if (req.referenceScope === 'sessions') return undefined
      return crumbsFor(req.query, req.quoted === true, req.drilled, t)
    },
    onPick({ candidate, session, action }) {
      if (candidate.disabled) return undefined
      const value = parseCandidate(candidate.value)
      if (value?.kind === 'session-target') {
        const address = ctx.get('zenSessionTargets')?.locate(session.sessionId, value.sessionId)
        return { insert: crossHostReference(value.label, address, t('sessionTarget.unavailable', { label: value.label })) }
      }
      if (value?.kind === 'file') {
        // A directory row carries two verbs: the settling pick resolves the
        // folder itself as an atomic reference, while the drill action (Tab /
        // row chevron / a header crumb) keeps the literal descent text and
        // the open menu.
        if (value.fileKind === 'directory' && action === 'drill') {
          return { text: value.mention, continue: true }
        }
        const mention = absoluteMention(value.mention, sessionDirectory(sessions, session.sessionId))
        // The Host has just listed this path, so its sent echo renders as a chip without a stat.
        presence.confirm(session.sessionId, mentionPath(mention))
        return {
          insert: {
            source: 'reference',
            ref: mention,
            label: value.fileKind === 'directory' ? `${value.label}/` : value.label,
            appearance: value.fileKind === 'directory' ? 'folder' : 'file',
            clipboardText: mention,
          },
        }
      }
      if (value?.kind === 'session') {
        return {
          insert: {
            source: 'reference',
            ref: value.mention,
            label: value.label,
            appearance: 'session',
            clipboardText: value.mention,
          },
        }
      }
      return undefined
    },
    openReference(session, { ref, appearance }) {
      if (appearance !== 'file') return false
      const path = mentionPath(ref)
      ctx.sidebarRight.openResource(fileAddressFor(session.sessionId, sessionDirectory(sessions, session.sessionId), path))
      return true
    },
    codec: {
      clipboardText: ref => ref,
      serialize: ref => Promise.resolve(ref),
    },
  }
  const inputTriggers = ctx.get('inputTriggers') as InputTriggerServiceContract
  ctx.effect(() => inputTriggers.registerSource(source), 'ui-reference: @ source')
}

type Translate = (key: ReferenceKey, params?: Record<string, unknown>) => string

/**
 * Spell a listed mention by its absolute path, so the sent text names the same file after the Session's directory moves.
 * @param mention - the listed `@path` spelling, relative to the Session's directory.
 * @param directory - the Session's directory, when known.
 * @returns the absolute spelling; the listed one when the path is already absolute, no directory is known, or the
 *   absolute path cannot be written as a mention.
 */
function absoluteMention(mention: string, directory: string | undefined): string {
  const listed = mentionPath(mention)
  const path = resolveWorkspacePath(directory, listed)
  if (path === listed) return mention
  return formatFileMention({ path, kind: 'file' }, mention.startsWith('@"')) ?? mention
}

type ReferenceCandidateValue =
  | { kind: 'file'; fileKind: FileReferenceCandidate['kind']; label: string; mention: string }
  | { kind: 'session'; label: string; mention: string }
  | { kind: 'session-target'; label: string; sessionId: string }

/**
 * The breadcrumb of a drilled directory listing, from the workspace root down
 * to the directory being listed.
 *
 * Only a drill produces one: a path the user typed carries its own context in
 * the draft, while a drill replaced the text they were reading with a deeper
 * one and owes them the way back.
 * @param query - the live query, path text following `@` or `@"`.
 * @param quoted - whether the active token is an open quoted path.
 * @param drilled - whether a drill pick, rather than typing, produced the query.
 * @param t - the reference dictionary.
 * @returns the crumbs, or undefined when this listing needs no header.
 */
function crumbsFor(
  query: string,
  quoted: boolean,
  drilled: boolean,
  t: Translate,
): readonly InputTriggerCrumb[] | undefined {
  if (!drilled) return undefined
  const slash = query.lastIndexOf('/')
  if (slash < 0) return undefined
  const segments = query.slice(0, slash).split('/').filter(segment => segment !== '')
  const crumbs: InputTriggerCrumb[] = [{
    label: t('crumb.root'),
    value: directoryValue(t('crumb.root'), quoted ? '@"' : '@'),
  }]
  for (const [index, segment] of segments.entries()) {
    const path = segments.slice(0, index + 1).join('/')
    const mention = formatFileMention({ path, kind: 'directory' }, quoted)
    // A trail whose steps cannot all be written back as mention text would
    // send the user somewhere they did not click; show no header instead.
    if (mention === undefined) return undefined
    crumbs.push({
      label: segment,
      value: directoryValue(segment, mention),
      ...(index === segments.length - 1 ? { current: true } : {}),
    })
  }
  return crumbs
}

/** Project one directory destination as the drill payload `onPick` already understands. */
function directoryValue(label: string, mention: string): string {
  const value: ReferenceCandidateValue = { kind: 'file', fileKind: 'directory', label, mention }
  return JSON.stringify(value)
}

function fileCandidate(
  candidate: FileReferenceCandidate,
  preserveQuote: boolean,
  withLocation: boolean,
  t: Translate,
) {
  const mention = formatFileMention(candidate, preserveQuote)
  if (mention === undefined) return []
  const slash = candidate.path.lastIndexOf('/')
  const name = candidate.path.slice(slash + 1)
  const parent = slash < 0 ? '' : candidate.path.slice(0, slash)
  const directory = candidate.kind === 'directory'
  const value: ReferenceCandidateValue = {
    kind: 'file',
    fileKind: candidate.kind,
    label: name,
    mention,
  }
  return [{
    id: `file:${candidate.path}`,
    name: `${name}${directory ? '/' : ''}`,
    // The location is the parent alone: repeating the name the row already
    // shows says nothing, and a workspace-root entry has no parent to name.
    ...(withLocation && parent !== '' ? { description: parent } : {}),
    icon: directory ? 'folder' as const : 'file' as const,
    section: t('section.files'),
    value: JSON.stringify(value),
    ...(directory ? { drill: true } : {}),
  }]
}

function sessionCandidate(
  candidate: SessionReferenceMentionCandidate,
  label: string,
  updatedAt: number,
  now: number,
  home: string | undefined,
  section: string,
  t: Translate,
  hint: string | undefined,
  withContext: boolean,
  description: CandidateDescription | undefined,
  foreignHost?: string,
) {
  const { unit, n } = relativeTime(updatedAt, now)
  const age = unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
  const location = candidate.sameWorkspace && !hint
    ? undefined
    : candidate.cwd === undefined ? t('candidate.noCwd') : abbreviateHomePath(candidate.cwd, home)
  const disabled = foreignHost !== undefined && withContext
  const value: ReferenceCandidateValue = foreignHost === undefined
    ? { kind: 'session', label, mention: candidate.mention }
    : { kind: 'session-target', label, sessionId: candidate.sessionId }
  return {
    id: `session:${candidate.sessionId}`,
    name: label,
    description: [foreignHost, description?.label, hint, ...(disabled ? [t('sessionTarget.noContext'), description?.detail] : [description?.detail, location, age])]
      .filter(part => part !== undefined).join(' · '),
    icon: 'session' as const,
    section,
    ...(disabled ? { disabled: true } : { value: JSON.stringify(value) }),
  }
}

function parseCandidate(value: string | undefined): ReferenceCandidateValue | undefined {
  if (value === undefined) return undefined
  return JSON.parse(value) as ReferenceCandidateValue
}
