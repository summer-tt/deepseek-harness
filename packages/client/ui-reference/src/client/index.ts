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
 * workspace is not the current one. A session is dated from the Host session
 * list, so the `@` menu and the session list never disagree about its age.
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
import { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserTextNodeProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { FileReference, FolderReference, type FileReferenceInjected } from './FileReference.tsx'
import { fileReferenceRule, folderReferenceRule } from './user-text-rules.ts'
import { catalogSessionMention, formatSessionTarget, sessionRoute } from './session-target.ts'
export type {} from './user-text-rules.ts'
import type {
  ClientSessionContext, InputTriggerCrumb, InputTriggerServiceContract, InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import type { SessionReferenceMentionCandidate } from '@deepseek-ai/dsh-session-reference/types'
import { abbreviateHomePath, fileAddressFor, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { en, ja, es, fr, de, ru, pt, NS, zh, type ReferenceKey } from './locales.ts'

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

/** Required services: the trigger registry, the Remote namespaces, and the copy. */
export const inject = [
  'inputTriggers', 'locale', 'sessions', 'remote', 'remote.fileReferences',
  'remote.sessionReferenceResolver', 'sidebarRight', 'slots', 'uiConversation', 'workspaces',
]

/**
 * Register the combined `@file` / `@session` source and independent file/folder text providers.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-reference: dictionaries')
  const t = ctx.locale.bind(NS)
  const sessions = ctx.get('sessions') as ISessions
  ctx.uiConversation.userText.register(fileReferenceRule)
  ctx.uiConversation.userText.register(folderReferenceRule)
  ctx.slots.inject('conversation.user.text.node', function* () {
    yield ctx.slots.register({
      name: 'conversation.user.text.node', key: 'file', priority: 100, locale: NS,
      inject: (sessionId: UserTextNodeProps<'file'>['sessionId']): FileReferenceInjected => ({
        resolveFilePath: path => resolveWorkspacePath(sessions.list.getSnapshot().byId[sessionId]?.cwd, path),
        openFile: (path) => {
          const cwd = sessions.list.getSnapshot().byId[sessionId]?.cwd
          ctx.sidebarRight.openResource(fileAddressFor(sessionId, cwd, path))
        },
      }),
    }, FileReference)
    yield ctx.slots.register({ name: 'conversation.user.text.node', key: 'folder', priority: 100 }, FolderReference)
  })
  const source: InputTriggerSource = {
    trigger: '@',
    name: 'reference',
    showGroupTitle: false,
    async candidates(session: ClientSessionContext, { query, quoted, drilled, signal, publish }) {
      if (sessions.binding(session.sessionId) === undefined) {
        throw new Error(`reference candidates require a retained session "${session.sessionId}"`)
      }
      const catalogQuery = quoted !== true && query !== '~' && !/[\\/]/u.test(query)
      const target = sessions.list.getSnapshot().byId[session.sessionId]
      const route = sessionRoute(session.sessionId)
      const peerTargets = ctx.get('zenSessionTargets')
      const catalog = (crossHost: boolean, archived: ReadonlySet<string>) => {
        if (!catalogQuery) return []
        const { ids, byId } = sessions.list.getSnapshot()
        const needle = query.toLocaleLowerCase()
        return ids.flatMap((id) => {
          const row = byId[id]
          if (id === session.sessionId || row === undefined || row.blank || archived.has(id)) return []
          const candidateRoute = sessionRoute(id)
          const otherHost = candidateRoute !== route
          if (otherHost !== crossHost || (row.origin === 'subagent' && (otherHost || row.parentId !== session.sessionId))) return []
          const label = row.displayTitle?.trim() || row.title?.trim() || id
          if (![id, label, row.cwd].some(value => value?.toLocaleLowerCase().includes(needle))) return []
          const mention = otherHost ? '' : catalogSessionMention(label, id)
          return [{ sessionId: id, label, mention, createdAt: row.updatedAt,
            ...row.cwd === undefined ? {} : { cwd: row.cwd },
            sameWorkspace: !otherHost && row.cwd !== undefined && row.cwd === target?.cwd }]
        }).sort((left, right) => Number(right.sameWorkspace) - Number(left.sameWorkspace) || right.createdAt - left.createdAt).slice(0, 50)
      }
      const rows = (fileItems: readonly FileReferenceCandidate[], sessionItems: readonly SessionReferenceMentionCandidate[]) => {
        const withLocation = crumbsFor(query, quoted === true, drilled, t) === undefined
        const now = Date.now()
        const home = ctx.remote.$host.home
        const listed = sessions.list.getSnapshot().byId
        const sessionRows = sessionItems.map((candidate) => {
          const summary = listed[candidate.sessionId]
          const child = summary?.origin === 'subagent' && summary.parentId === session.sessionId
          const otherHost = sessionRoute(candidate.sessionId) !== route
          return { child, row: sessionCandidate(candidate, candidate.displayTitle ?? candidate.label,
            summary?.updatedAt ?? candidate.createdAt, now, home,
            t(child ? 'section.subagents' : 'section.sessions'), t,
            otherHost ? peerTargets?.hostLabel(candidate.sessionId) ?? sessionRoute(candidate.sessionId) ?? 'Local' : undefined) }
        })
        return [
          ...fileItems.flatMap(candidate => fileCandidate(candidate, quoted === true, withLocation, t)),
          ...sessionRows.filter(item => item.child).map(item => item.row),
          ...sessionRows.filter(item => !item.child).map(item => item.row),
        ]
      }
      let fileItems: readonly FileReferenceCandidate[] = []
      let nativeSessions: readonly SessionReferenceMentionCandidate[] | undefined
      const currentRows = () => {
        const workspace = ctx.workspaces.list.getSnapshot()
        if (workspace.phase === 'pending') return rows(fileItems, [])
        const archived = new Set<string>(workspace.archivedSessionIds)
        return rows(fileItems, [
          ...(nativeSessions?.filter(candidate => !archived.has(candidate.sessionId)) ?? catalog(false, archived)),
          ...catalog(true, archived),
        ])
      }
      const publishCurrent = () => {
        if (!signal.aborted) publish?.(currentRows())
      }
      if (catalogQuery) publishCurrent()
      const refreshingCatalog = catalogQuery && (peerTargets !== undefined || route !== undefined
        || sessions.list.getSnapshot().ids.some(id => sessionRoute(id) !== undefined))
        ? Promise.allSettled([sessions.refresh().then(publishCurrent), peerTargets?.refresh().then(publishCurrent)])
        : undefined
      await sessions.using(
        session.sessionId,
        { source: 'referenceCandidates', signal },
        async (reference) => {
          signal.throwIfAborted()
          const state = reference.binding.session.getSnapshot()
          if (state.openState !== 'open') {
            throw state.openError ?? new Error(`session "${session.sessionId}" is not open`)
          }
          const fileLookup = ctx.remote.fileReferences.list(session.sessionId, query, signal)
            .then((result) => {
              if (result.ok) fileItems = result.value
              publishCurrent()
            }, () => {})
          const sessionLookup = quoted === true ? undefined
            : ctx.remote.sessionReferenceResolver.candidates(session.sessionId, query, signal)
              .then((result) => {
                if (result.ok) nativeSessions = result.value
                publishCurrent()
              }, () => {})
          await Promise.all([fileLookup, sessionLookup])
        },
      )
      if (signal.aborted) return []
      if (refreshingCatalog !== undefined) await refreshingCatalog
      return signal.aborted ? [] : currentRows()
    },
    header(_session: ClientSessionContext, req) {
      return crumbsFor(req.query, req.quoted === true, req.drilled, t)
    },
    onPick({ candidate, action, session }) {
      const value = parseCandidate(candidate.value)
      if (value?.kind === 'session-target') {
        const address = ctx.get('zenSessionTargets')?.locate(session.sessionId, value.sessionId)
        const locator = address !== undefined && /^zr~[a-f0-9]{8}~[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(address)
          ? address : undefined
        const text = formatSessionTarget(value.label, locator)
        return {
          insert: {
            source: 'reference',
            ref: text,
            label: locator === undefined ? t('sessionTarget.unavailable', { label: value.label }) : value.label,
            appearance: 'session',
            clipboardText: text,
          },
        }
      }
      if (value?.kind === 'file') {
        // A directory row carries two verbs: the settling pick resolves the
        // folder itself as an atomic reference, while the drill action (Tab /
        // row chevron / a header crumb) keeps the literal descent text and
        // the open menu.
        if (value.fileKind === 'directory' && action === 'drill') {
          return { text: value.mention, continue: true }
        }
        return {
          insert: {
            source: 'reference',
            ref: value.mention,
            label: value.fileKind === 'directory' ? `${value.label}/` : value.label,
            appearance: value.fileKind === 'directory' ? 'folder' : 'file',
            clipboardText: value.mention,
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
      const path = ref.startsWith('@"') ? ref.slice(2, -1) : ref.slice(1)
      const cwd = sessions.list.getSnapshot().byId[session.sessionId]?.cwd
      ctx.sidebarRight.openResource(fileAddressFor(session.sessionId, cwd, path))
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
  foreignHost?: string,
) {
  const { unit, n } = relativeTime(updatedAt, now)
  const age = unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
  // Candidates are ranked by workspace affinity, so the location only tells
  // the user something when it is not the workspace they are already in.
  const location = candidate.sameWorkspace
    ? undefined
    : candidate.cwd === undefined ? t('candidate.noCwd') : abbreviateHomePath(candidate.cwd, home)
  const value: ReferenceCandidateValue = foreignHost === undefined
    ? { kind: 'session', label, mention: candidate.mention }
    : { kind: 'session-target', label, sessionId: candidate.sessionId }
  return {
    id: `session:${candidate.sessionId}`,
    name: label,
    description: [foreignHost, location, age].filter(part => part !== undefined).join(' · '),
    icon: 'session' as const,
    section,
    value: JSON.stringify(value),
  }
}

function parseCandidate(value: string | undefined): ReferenceCandidateValue | undefined {
  if (value === undefined) return undefined
  return JSON.parse(value) as ReferenceCandidateValue
}
