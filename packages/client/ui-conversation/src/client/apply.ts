import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
/** Registers the target-neutral Conversation assembly, shell, input, and docks. */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
import type { ConversationConfig } from '../types.ts'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote-events'
import { IconPaperclipOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createSnapshotStore, type BoundActions, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only service and declaration merges used by this assembly.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ShortcutCatalogEntry, ShortcutCommandId, ShortcutFixedCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { UiConversation } from './conversation/assembly.ts'
import { UserText, PlainUserText, SessionReference } from './user-text/UserText.tsx'
import { sessionReferenceRule } from './user-text/session-reference-rule.ts'
import { collapseWhitespaceRule, trimWhitespaceRule } from './user-text/whitespace-rules.ts'
import type { ConversationFocus, ConversationFocusKind, ViewTab } from './contract/views.ts'
import { inputBarChildren } from './contract/slots.ts'
import type {
  ComposerBarInjected, ConversationInjected, ConversationSessionHeaderInjected, ConversationShellInjected,
  ConversationSessionInjected, DraftFileUploads, UserTextInjected,
} from './contract/slots.ts'
import type { InputNotice } from './contract/input.ts'
import type { ReferenceInsert } from './contract/draft-editor.ts'
import { createConversationStore, readConversationViewPreference } from './stores.ts'
import { formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import { ConversationController, UnsupportedImageMediaTypeError, isImageMediaType } from './service.ts'
import type { IConversation } from './service.ts'
import { ComposerBlockRegistry } from './input/blocks.ts'
import type { ComposerBlock } from './contract/composer-blocks.ts'
import { InputHub } from './input/hub.ts'
import { getStashActions } from './stash.ts'
import { createComposerFileIntake } from './input/file-intake.ts'
import { cachedComposer, ComposerSubmissionPolicy } from './input/submission-policy.ts'
import { SessionOutbox, showOutboxRow, type OfflinePrompt } from './outbox/session-outbox.ts'
import type { OutboxEntry } from './outbox/store.ts'
import { OfflineRows, outboxLabels } from './outbox/OfflineRows.tsx'
import { createElement } from 'react'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ConversationError } from './error.ts'
import { queueDockEntry } from './queue/QueueDock.tsx'
import { QueueEditor, noQueueEdit } from './queue/editor.ts'
import { EnterBehaviorRow } from './settings/EnterBehaviorRow.tsx'
import type { EnterBehaviorRowInjected } from './settings/EnterBehaviorRow.tsx'
import { ConversationRoot } from './skeleton/ConversationRoot.tsx'
import { ConversationContent } from './skeleton/ConversationContent.tsx'
import { SessionlessDraftEditor } from './input/editor/SessionlessDraftEditor.tsx'
import { deleteBackwardBy } from './input/editor/delete-word.ts'
import { ConversationPanel } from './skeleton/ConversationPanel.tsx'
import { ConversationHeader } from './skeleton/ConversationHeader.tsx'
import { ConversationSession, ConversationSessionHeader } from './skeleton/ConversationSession.tsx'
import { InputBar } from './skeleton/InputBar.tsx'
import { todoDockEntry } from './skeleton/TodoPanel.tsx'
import { installStopShortcut } from './stop-shortcut.ts'
import { createConversationNavigation } from './conversation-navigation.ts'
import { createHeroNavigation } from './hero-navigation.ts'
import { TRAJECTORY_VIEW_ID, resolveActiveView } from './view-selection.ts'
import { createViewPins } from './view-pins.ts'
import { en, ja, es, fr, de, ru, pt, NS, zh, type ConversationKey } from './locales.ts'
import { CONVERSATION_SETTINGS_NAMESPACE, type ConversationSettings } from '../submission-settings.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Conversation shell, composer, queue, and dock copy. */
    conversation: ConversationKey
  }
}

/**
 * Services required by the Conversation plugin. `uiSession.sessionStatus` provides the `useSessionStatus` hook the
 * Conversation shell renders with, and `uiResponsive` provides the input bar's `useMobile`, so the plugin unloads and
 * reloads with them.
 */
export const inject = [
  'slots', 'sessions', 'fileUpload', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace', 'locale', 'configForms',
  'uiResponsive',
]


// Stable no-session sources keep the renderer's observable-hook cache and
// hook order unchanged across current-Session transitions.
const ABSENT_NOTICES = {
  getSnapshot: (): InputNotice | null => null,
  subscribe: () => () => {},
}
const ABSENT_BLOCK = {
  getSnapshot: (): ComposerBlock | undefined => undefined,
  subscribe: () => () => {},
}
const EMPTY_LEXICON: ReadonlyMap<'/' | '@', readonly string[]> = new Map()
const ABSENT_LEXICON = {
  getSnapshot: () => EMPTY_LEXICON,
  subscribe: () => () => {},
}
const ABSENT_MENU_LAUNCHER = {
  getSnapshot: (): null => null,
  subscribe: () => () => {},
}
const EMPTY_FILE_UPLOADS: DraftFileUploads = {}
const ABSENT_FILE_UPLOADS = {
  getSnapshot: () => EMPTY_FILE_UPLOADS,
  subscribe: () => () => {},
}

/**
 * Browser-shell bridge reporting the harness-host path of a picked file. The
 * Desktop preload exposes it on the application document; a served Web page
 * has none, so every non-image file uploads there.
 */
interface HostPathBridge {
  /** Absolute harness-host path of one picked file, or empty when the shell has none for it. */
  pathFor(file: File): string
}

/** The shell-installed bridge, when this document runs inside the Desktop application. */
function hostPathBridge(): HostPathBridge | undefined {
  return (globalThis as { __DSH_HOST_PATHS__?: HostPathBridge }).__DSH_HOST_PATHS__
}

interface WorkspaceNavigation {
  openSession(sessionId: SessionId): void
  openHeroWorkspace?: WorkspaceNavigation['openWorkspace']
  openWorkspace(
    workspaceId: Parameters<ConversationShellInjected['openWorkspace']>[0],
    beforeOpen: (sessionId: SessionId) => void,
  ): Promise<void>
}

/** Action registration used by the composer without importing its command-UI consumer. */
interface FileCommandRegistry {
  register(contribution: {
    name: string
    label(): string
    icon: typeof IconPaperclipOutlineRegular
    available(session: { sessionId: SessionId }): boolean
    ui: { kind: 'action'; run(session: { sessionId: SessionId }): void }
  }): () => void
}

/** Resolve the session-scoped Conversation action face, failing loud. */
function scopedConversation(sessions: ISessions, id: SessionId): IConversation {
  const scoped = sessions.scope(id)
  if (scoped === undefined) throw new Error(`ui-conversation: session "${id}" resolved no scope`)
  const conversation = scoped.get('conversation')
  if (conversation === undefined) {
    throw new Error('ui-conversation: conversation service unavailable through the session scope')
  }
  return conversation
}

/** Resolve package-internal attachment operations from the public service. */
function concreteConversation(ctx: Context): ConversationController {
  const conversation = ctx.get('conversation') as ConversationController | undefined
  if (conversation === undefined) throw new Error('ui-conversation: conversation service unavailable')
  return conversation
}

/**
 * Mount the Conversation core and target-neutral presentation.
 * @param ctx - Client root context.
 * @param config - Host-synced live configuration.
 */
export function apply(ctx: Context, config: SyncedConfig<ConversationConfig>): void {
  const sessions = ctx.sessions
  const slots = ctx.slots
  const fileUploadLimit = config.maxConcurrentFileUploads
  const workspaceNavigation = ctx.get('uiWorkspace') as WorkspaceNavigation
  const uiConversation = new UiConversation(ctx, sessions)
  uiConversation.userText.register(sessionReferenceRule)
  uiConversation.userText.register(collapseWhitespaceRule)
  uiConversation.userText.register(trimWhitespaceRule)
  slots.registerFactory({
    name: 'conversation.user.text',
    scope: 'session',
    inline: true,
    children: {
      'conversation.user.text.node': { kind: 'keyed', scope: 'session', inline: true },
    },
    inject: (): UserTextInjected => ({
      hooks: {
        userTextRevision: {
          getSnapshot: () => uiConversation.userText.getSnapshot(),
          subscribe: listener => uiConversation.userText.subscribe(listener),
        },
      },
      createUserTextEvaluator: () => uiConversation.userText.createEvaluator(),
      reportTransformFailure: (error) => { console.error('[ui-conversation] user-text transformation failed:', error) },
    }),
  }, UserText)
  slots.inject('conversation.user.text.node', function* () {
    yield slots.register({ name: 'conversation.user.text.node', key: 'text', priority: 100 }, PlainUserText)
    yield slots.register({ name: 'conversation.user.text.node', key: 'session', priority: 100 }, SessionReference)
  })

  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-conversation: dictionaries')
  const t = ctx.locale.bind(NS)
  const conversationStore = createConversationStore()
  const submissionPolicy = new ComposerSubmissionPolicy(
    ctx.configForms.get<ConversationSettings>(CONVERSATION_SETTINGS_NAMESPACE),
  )

  ctx.effect(() => () => { submissionPolicy.dispose() })

  ctx.slots.inject('settings.general.group.interaction.item', () => ctx.slots.register({
    name: 'settings.general.group.interaction.item',
    id: 'composer-enter',
    order: 0,
    locale: NS,
    inject: (): EnterBehaviorRowInjected => ({
      hooks: { busyEnter: submissionPolicy.busyEnter },
      setBusyEnter: (behavior) => { submissionPolicy.setBusyEnter(behavior) },
    }),
  }, EnterBehaviorRow))

  const viewTabs = (): ViewTab[] => {
    const tabs: ViewTab[] = []
    for (const entry of slots.entries('conversation.view')) {
      /* v8 ignore next -- list registration validates id at load. */
      if (entry.options.id === undefined) continue
      if (!ctx.configForms.developerTools.enabled.getSnapshot() && entry.options.id === TRAJECTORY_VIEW_ID) continue
      tabs.push({
        id: entry.options.id,
        label: resolveSlotLabel(entry.options.label) ?? entry.options.id,
      })
    }
    return tabs
  }
  const activateView = (sessionId: SessionId, preferred: string | null): void => {
    const active = resolveActiveView(viewTabs(), preferred)
    if (active !== undefined) uiConversation.binding(sessionId).activate(active.id)
  }
  const restoreView = (sessionId: SessionId): void => {
    activateView(sessionId, readConversationViewPreference(sessionId))
  }
  const conversationViews = createSnapshotStore<readonly ViewTab[]>(viewTabs())
  const viewPins = createViewPins()
  const viewActions = {
    getSnapshot: () => slots.entriesOfSlot('conversation.session.header.views.actions').length > 0,
    subscribe: (listener: () => void) => slots.subscribe('conversation.session.header.views.actions', listener),
  }
  const bindings = new Set<SessionBinding>()
  const trackedBindings = new WeakSet<SessionBinding>()
  const trackBinding = (binding: SessionBinding): void => {
    if (trackedBindings.has(binding)) return
    trackedBindings.add(binding)
    bindings.add(binding)
    binding.ctx.effect(() => () => { bindings.delete(binding) }, 'ui-conversation: active Provider binding')
  }
  const refreshViews = (): void => {
    const current = conversationViews.getSnapshot()
    const next = viewTabs()
    const unchanged = current.length === next.length
      && current.every((tab, index) => {
        const candidate = next.at(index)
        return candidate !== undefined && tab.id === candidate.id && tab.label === candidate.label
      })
    if (!unchanged) conversationViews.set(next)
    for (const binding of bindings) restoreView(binding.sessionId)
  }
  ctx.effect(() => {
    const disposeViews = slots.subscribe('conversation.view', refreshViews)
    const disposeLocale = ctx.locale.subscribe(refreshViews)
    const disposeDeveloperTools = ctx.configForms.developerTools.enabled.subscribe(refreshViews)
    return () => {
      disposeDeveloperTools()
      disposeLocale()
      disposeViews()
    }
  }, 'ui-conversation: View selection')

  const composerBlocks = new ComposerBlockRegistry()
  const offline = (id: SessionId): boolean => {
    const state = sessions.binding(id)?.session.getSnapshot()
    return state === undefined || cachedComposer(state) || composerBlocks.storeFor(id).getSnapshot()?.allowOfflineStaging === true
  }
  const stop = (sessionId: SessionId): void => {
    if (offline(sessionId)) return
    scopedConversation(sessions, sessionId).cancel().catch((_error: unknown) => {
      // Stop failure is published through Session promptError.
    })
  }
  const stopShortcut = createSnapshotStore<readonly string[]>([])
  const stashRevision = createSnapshotStore(0)
  let stashRegistration = new AbortController()
  const rotateStashRegistration = (): void => {
    const previous = stashRegistration
    stashRegistration = new AbortController()
    previous.abort()
  }
  ctx.on('internal/service', (name: string) => {
    if (name !== 'stashActionsProvider') return
    rotateStashRegistration()
    stashRevision.set(stashRevision.getSnapshot() + 1)
  })
  ctx.effect(() => () => { stashRegistration.abort() }, 'ui-conversation: Stash registration')
  const navigation = createConversationNavigation(sessions, deleteBackwardBy)
  ctx.effect(() => ctx.provide('conversationNavigation', navigation.service), 'ui-conversation: mounted conversation views')
  const heroNavigation = createHeroNavigation()
  ctx.effect(() => ctx.provide('heroNavigation', heroNavigation.service), 'ui-conversation: hero picker navigation')
  const registerConversationTarget = navigation.register
  const shortcutCatalog = createSnapshotStore<readonly ShortcutCatalogEntry[]>([])
  ctx.inject(['shortcuts'], (scope) => {
    scope.effect(() => {
      const catalog = scope.shortcuts.catalog
      const publish = (): void => { shortcutCatalog.set(catalog.getSnapshot()) }
      publish()
      return catalog.subscribe(publish)
    }, 'ui-conversation: shortcut catalog')
    const fixedInputs: readonly ShortcutFixedCommand[] = [
      { id: 'fixed.send' as ShortcutCommandId, label: () => t('input.send'), keys: ['Enter'],
        bindings: [{ code: 'Enter', modifiers: [] }], group: 'input' },
      { id: 'fixed.newline' as ShortcutCommandId, label: () => t('shortcut.newline'),
        keys: scope.shortcuts.describeBinding({ code: 'Enter', modifiers: ['shift'] }).keys,
        bindings: [{ code: 'Enter', modifiers: ['shift'] }], group: 'input' },
      { id: 'fixed.complementary' as ShortcutCommandId, label: () => t('shortcut.complementary'),
        keys: scope.shortcuts.describeBinding({ code: 'Enter', modifiers: ['primary'] }).keys,
        bindings: [{ code: 'Enter', modifiers: ['control'] }, { code: 'Enter', modifiers: ['meta'] }], group: 'input' },
      { id: 'fixed.slash' as ShortcutCommandId, label: () => t('shortcut.slash'), keys: ['/'],
        bindings: [{ code: 'Slash', modifiers: [] }], group: 'input' },
      { id: 'fixed.mention' as ShortcutCommandId, label: () => t('shortcut.mention'), keys: ['@'],
        bindings: [{ code: 'Digit2', modifiers: ['shift'] }], group: 'input' },
    ]
    for (const command of fixedInputs) {
      scope.effect(() => scope.shortcuts.registerFixed(command), `ui-conversation: ${command.id}`)
    }
    scope.effect(() => installStopShortcut(
      scope.shortcuts, sessions, binding => uiConversation.binding(binding).openTurn, ctx.uiSession, stop,
      () => t('input.stop'), (keys) => { stopShortcut.set(keys) },
    ), 'ui-conversation: stop shortcut')
  })

  const outbox = new SessionOutbox(sessions)
  const noOfflineStaging = createSnapshotStore(false)
  const noOnlineOutboxSend = createSnapshotStore(undefined)
  const queueEditors = new Map<SessionBinding, QueueEditor>()
  ctx.effect(() => () => {
    for (const editor of queueEditors.values()) editor.dispose()
    queueEditors.clear()
  }, 'conversation: release queue editors')
  const inputHub = new InputHub(ctx, t, (id, text, attachments, mode, quoteRanges) => {
    // A live queue may already contain a send awaiting its receipt. Never add
    // a new draft when the route drops between the gesture and this sink.
    const live = outbox.canTrack(id)
    const pending = outbox.available(id)
    if (offline(id) || (!live && pending)) {
      return Promise.resolve({ kind: 'error', text: t('offline.reasonUnknown') })
    }
    if (pending && attachments.length > 0) {
      throw new ConversationError(t('offline.attachmentsUnsupported'), 'CONVERSATION_ATTACHMENTS_BLOCKED')
    }
    if (attachments.length > 0 || text.trim() === '' || !live) return undefined
    return Promise.resolve(outbox.stage(id, text, mode, quoteRanges)
      ? { kind: 'success' } : { kind: 'error', text: t('offline.stageUnavailable') })
  }, id => sessions.binding(id)?.session.getSnapshot().historyAvailability === 'cached',
  binding => queueEditors.get(binding)?.ownsComposer === true,
  (binding, mode) => { queueEditors.get(binding)?.actions.send(mode) })
  const queueEditorFor = (id: SessionId): QueueEditor => {
    const binding = sessions.binding(id)
    if (binding === undefined) {
      throw new ConversationError(`queue editor: session "${id}" resolved no binding`, 'CONVERSATION_SESSION_UNAVAILABLE')
    }
    const existing = queueEditors.get(binding)
    if (existing !== undefined) return existing
    const shell = inputHub.shellFor(binding)
    const conversation = concreteConversation(ctx)
    let transferAllowed = false
    let promptAllowed = false
    const turnSource = uiConversation.binding(binding).openTurn
    const editor = new QueueEditor({
      session: binding.session,
      canBegin: () => {
        const phase = shell.snapshot.phase
        return (phase === 'plain' || phase === 'claimed') && composerBlocks.storeFor(id).getSnapshot() === undefined
      },
      canTransfer: () => transferAllowed,
      canPrompt: () => promptAllowed && !offline(id) && !inputHub.draftSuspended(id),
      activeTurn: () => {
        if (turnSource.getSnapshot() === undefined) return undefined
        const events = binding.eventSource.getSnapshot().entries
        const event = events.findLast(({ event }) => event.type === 'turn/start' || event.type === 'turn/end')?.event
        return event?.type === 'turn/start' ? event.seq : undefined
      },
      onStart: () => { shell.dismissPopup() },
      adopt: (draft) => {
        const seated = conversation.createDrafts(id, [...draft.images.map(image => image.file), ...draft.picked], false)
        const displaced = shell.adoptDraft({ ...draft, references: [] }, seated.map(entry => entry.id))
        // A refused adoption keeps the draft that was there and releases only the new images.
        if (displaced === undefined) {
          conversation.releaseDraftAttachments(seated)
          return undefined
        }
        // The row's own images keep their adopted bytes; restored picks are
        // draft entries that still serialize on delivery. Both belong to this
        // edit for cleanup.
        const ids = seated.map(entry => entry.id)
        return { adopted: ids.slice(0, draft.images.length), restored: ids.slice(draft.images.length), displaced }
      },
      release: (ids) => { conversation.releaseDraftAttachments(conversation.resolveDraftAttachments(ids)) },
      vacate: (ids) => {
        if (inputHub.queueImagesHidden(id)) inputHub.releaseDraftSession(id, shell)
        shell.adoptDraft('', [])
        conversation.releaseDraftAttachments(conversation.resolveDraftAttachments(ids))
      },
      composer: () => {
        const state = shell.snapshot
        const present = conversation.resolveDraftAttachments(state.attachmentIds)
        return {
          ...shell.draftSnapshot,
          attachmentIds: state.attachmentIds,
          imagesHidden: inputHub.queueImagesHidden(id),
          images: present.flatMap(attachment => attachment.kind === 'image'
            ? [{ id: attachment.id, file: attachment.file }]
            : []),
        }
      },
      observe: (listener) => {
        const offInput = shell.state.subscribe(listener)
        const offUploads = conversation.fileUploads.subscribe(listener)
        return () => { offInput(); offUploads() }
      },
      // The ordinary draft-attachment serialization: generic files cite their
      // staged receipt and an upload that has not settled rejects the send.
      serializeAttachments: async ids => [...await conversation.serializeDraftAttachments(ids).then(result => result.attachments)],
    })
    const allowTransfer = ctx.uiSession.whenAccess(id, 'session/updateQueueAdvanced', () => {
      transferAllowed = true
      editor.refresh()
      return () => { transferAllowed = false; editor.refresh() }
    })
    const allowPrompt = ctx.uiSession.whenAccess(id, 'session/prompt', () => {
      promptAllowed = true
      editor.refresh()
      return () => { promptAllowed = false; editor.refresh() }
    })
    const stopTurn = turnSource.subscribe(() => { editor.refresh() })
    queueEditors.set(binding, editor)
    binding.ctx.effect(() => () => {
      editor.dispose()
      if (editor.ownsComposer) inputHub.releaseDraftSession(id, shell)
      stopTurn()
      allowPrompt()
      allowTransfer()
      queueEditors.delete(binding)
    }, 'conversation: queue editor')
    return editor
  }
  ctx.inject(['remote', 'connection'], (scope) => {
    const { generation: generations } = scope.get('connection') as { generation: ObservableSnapshot<{ readonly id: number } | undefined> }
    const currentGeneration = () => generations.getSnapshot()?.id
    let generation = currentGeneration()
    let lastGeneration = generation
    let rejected = false
    if (generation !== undefined) inputHub.beginDraftConnection()
    const trackGeneration = (): void => {
      const next = currentGeneration()
      if (next === generation) return
      generation = next
      if (next !== undefined) lastGeneration = next
      outbox.suspend()
      rejected = false
      inputHub.suspendDraftAuthorization()
      if (next !== undefined) inputHub.beginDraftConnection()
    }
    scope.effect(() => generations.subscribe(trackGeneration), 'conversation: draft authorization generation')
    scope.remote.$on('api-session/history-owner', ({ ownerEpoch, supportsExpectedPromptTurn }) => {
      if (rejected || generation === undefined) return
      inputHub.authorizeDraftOwner(ownerEpoch)
      if (supportsExpectedPromptTurn === true) outbox.authorize(ownerEpoch)
      else outbox.clear()
    })
    scope.remote.$on('api-session/history-route', (route) => {
      if (!rejected && generation !== undefined) inputHub.authorizeDraftRoute(route)
    })
    scope.remote.$on('api-session/history-unshared', (invalidation) => { inputHub.invalidateDraftRouteSession(invalidation) })
    scope.remote.$on('api-session/removed', (id) => { inputHub.removed(id); outbox.clear(id) })
    scope.on('connection/authentication-rejected', ({ generation: ended }) => {
      if (ended !== generation && !(generation === undefined && ended === lastGeneration)) return
      rejected = true
      outbox.clear()
      inputHub.resetDraftAuthorization()
    })
    scope.on('connection/history-authorization-ended', ({ generation: ended }) => {
      if (ended !== generation || rejected) return
      rejected = true
      outbox.suspend()
      inputHub.suspendDraftAuthorization()
    })
    scope.effect(() => () => { inputHub.resetDraftAuthorization(); outbox.clear() }, 'conversation: draft authorization')
  })

  ctx.inject(['commandUi'], (scope) => {
    const commands = scope.get('commandUi') as FileCommandRegistry
    scope.effect(() => commands.register({
      name: 'file',
      label: () => t('input.file'),
      icon: IconPaperclipOutlineRegular,
      available: session => inputHub.canPickFiles(session.sessionId),
      ui: { kind: 'action', run: (session) => { inputHub.pickFiles(session.sessionId) } },
    }), 'ui-conversation: File action')
  })

  // Conversation assembly and input share the Session binding lifecycle. The
  // source roster is installed before any consuming Slot entry.
  ctx.uiSession.provide({
    hooks: ['conversation', 'input'],
    props: ['inputActions'],
    resolve: (binding) => {
      trackBinding(binding)
      const shell = inputHub.shellFor(binding)
      const conversation = uiConversation.binding(binding)
      restoreView(binding.sessionId)
      return {
        hooks: {
          conversation: conversation.snapshot,
          input: shell.state,
        },
        props: { inputActions: shell.actions },
      }
    },
  })

  const shellInjected: ConversationShellInjected = {
    openWorkspace: (workspaceId, adopt) => workspaceNavigation.openHeroWorkspace?.(workspaceId, adopt)
      ?? workspaceNavigation.openWorkspace(workspaceId, adopt),
  }

  const registerConversationRoot = () => slots.register({
    name: 'main.conversation',
    children: {
      'conversation.header': { kind: 'single', scope: 'session-maybe' },
    },
  }, ConversationRoot)

  const openReferencedSession = (id: SessionId): void => { workspaceNavigation.openSession(id) }
  const renderDraftEditor: ConversationInjected['renderDraftEditor'] = props => createElement(SessionlessDraftEditor, {
    ...props, sessionActions: { t, open: openReferencedSession },
  })
  const registerConversationContent = () => slots.registerFactory({
    name: 'conversation.content',
    scope: 'session-maybe',
    locale: NS,
    children: {
      'conversation.session': { kind: 'single', scope: 'session' },
      'conversation.composer': { kind: 'chain', scope: 'session' },
      'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
      'conversation.hero.stash': { kind: 'single', scope: 'session-maybe' },
      'conversation.hero.frame': { kind: 'hoc', scope: 'root' },
      'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
      'conversation.hero.workspace': { kind: 'single', scope: 'root' },
      'conversation.hero.draftTarget': { kind: 'hoc', scope: 'root' },
      'conversation.hero.draftComposer': { kind: 'hoc', scope: 'root' },
      'conversation.hero.openingBar': { kind: 'single', scope: 'root' },
      'conversation.hero.agentPreset': { kind: 'single', scope: 'session-maybe' },
      'conversation.hero.options': { kind: 'list', scope: 'session' },
    },
    slots: {
      views: { scope: 'session' },
      widthControls: { scope: 'root' },
    },
    inject: (sessionId: SessionId | undefined): ConversationInjected => ({
      renderDraftEditor,
      hooks: {
        composerBlock: sessionId === undefined ? ABSENT_BLOCK : composerBlocks.storeFor(sessionId),
        shortcuts: shortcutCatalog,
      },
      registerHeroNavigation: heroNavigation.register,
      moveDraft: (nextId) => {
        if (sessionId !== undefined && nextId !== sessionId && !inputHub.draftSuspended(sessionId) && !inputHub.draftSuspended(nextId)) {
          const from = inputHub.shell(sessionId)
          // A draft with a submission in flight stays with the Session that is admitting it.
          if (from.snapshot.phase !== 'plain' && from.snapshot.phase !== 'claimed') return
          const draft = from.draftSnapshot
          const attachmentIds = from.snapshot.attachmentIds
          const next = inputHub.shell(nextId)
          if (attachmentIds.length === 0 || next.addAttachments(attachmentIds)) {
            const binding = sessions.binding(nextId)
            if (binding === undefined) {
              throw new Error(`ui-conversation: session "${nextId}" resolved no binding`)
            }
            // The same rule as intake: only an ordinary Session stages image uploads.
            const ordinary = binding.session.getSnapshot().subagent === null
            concreteConversation(ctx).rebindDraftFiles(nextId, attachmentIds, ordinary)
            if (draft.text !== '') {
              next.setDraft(draft)
              from.setDraft('')
            }
            if (attachmentIds.length > 0) {
              for (const id of attachmentIds) from.removeAttachment(id)
            }
          }
        }
      },
      registerConversationTarget,
    }),
  }, ConversationContent)

  const registerConversationSession = () => slots.register({
    name: 'conversation.session',
    children: {
      'conversation.view': { kind: 'list', scope: 'session' },
    },
    store: conversationStore,
    inject: (sessionId: SessionId, actions: BoundActions<typeof conversationStore>): ConversationSessionInjected => {
      const openView = (view: string, focus: ConversationFocus): void => {
        if (!viewTabs().some(tab => tab.id === view)) return
        const definition = uiConversation.views.entries().find(entry => entry.target === view)
        if (definition?.accepts?.includes(focus.kind) !== true) return
        activateView(sessionId, view)
        actions.openView(view, focus)
      }
      const inspectionTarget = (kind: ConversationFocusKind) => uiConversation.views.entries().find(definition =>
        definition.accepts?.includes(kind) === true
        && conversationViews.getSnapshot().some(view => view.id === definition.target),
      )
      const inspect = (focus: ConversationFocus): void => {
        const target = inspectionTarget(focus.kind)
        if (target !== undefined) openView(target.target, focus)
      }
      const inspectCall = (callId: string): void => { inspect({ kind: 'tool-call', callId }) }
      const inspectRequest = (turn: number, step: number): void => { inspect({ kind: 'request', turn, step }) }
      const subscribeInspection = (listener: () => void): () => void => {
        const disposeViews = conversationViews.subscribe(listener)
        const disposeDefinitions = uiConversation.views.subscribe(listener)
        return () => { disposeViews(); disposeDefinitions() }
      }
      return {
        hooks: {
          conversationViews,
          inspectCall: {
            getSnapshot: () => inspectionTarget('tool-call') === undefined ? undefined : inspectCall,
            subscribe: subscribeInspection,
          },
          inspectRequest: {
            getSnapshot: () => inspectionTarget('request') === undefined ? undefined : inspectRequest,
            subscribe: subscribeInspection,
          },
        },
        bindDraftPersistence: (write) => {
          const shell = inputHub.shell(sessionId)
          return shell.sharedDraft ? () => {} : shell.bindDraftPersistence(write)
        },
        openView,
      }
    },
  }, ConversationSession)

  const registerHeader = () => slots.register({
    name: 'conversation.header',
    children: {
      'conversation.header.leading': { kind: 'single', scope: 'root' },
      'conversation.session.header': { kind: 'single', scope: 'session' },
    },
  }, ConversationHeader)

  const registerSessionHeader = () => slots.register({
    name: 'conversation.session.header',
    locale: NS,
    children: {
      'conversation.session.header.lineage': { kind: 'single', scope: 'session' },
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.session.header.corner': { kind: 'single', scope: 'session' },
      'conversation.session.header.views.actions': { kind: 'list', scope: 'root' },
    },
    store: conversationStore,
    inject: (sessionId: SessionId, actions: BoundActions<typeof conversationStore>): ConversationSessionHeaderInjected => ({
      hooks: { conversationViews, entryPins: viewPins.unpinned, entryActions: viewActions },
      setPinned: viewPins.setPinned,
      open: (id) => { workspaceNavigation.openSession(id) },
      selectView: (view) => {
        activateView(sessionId, view)
        actions.setView(view)
      },
    }),
  }, ConversationSessionHeader)

  const fileIntake = createComposerFileIntake()
  const registerComposerBar = () => slots.register({
    name: 'conversation.composer.bar',
    locale: NS,
    children: inputBarChildren,
    inject: (sessionId: SessionId | undefined): ComposerBarInjected => {
      if (sessionId === undefined) {
        return {
          registerFileIntake: fileIntake,
          openReferencedSession,
          keyboard: undefined,
          addFiles: undefined,
          removeAttachment: undefined,
          resolveDraftAttachments: undefined,
          retryFileUpload: undefined,
          toggleCommandMenu: undefined,
          stop: undefined,
          retry: undefined,
          stashRevision,
          hooks: {
            offlineStaging: noOfflineStaging,
            onlineOutboxSend: noOnlineOutboxSend,
            queueEdit: noQueueEdit,
            stopShortcut,
            busyEnter: submissionPolicy.busyEnter,
            fileUploads: ABSENT_FILE_UPLOADS,
            notices: ABSENT_NOTICES,
            lexicon: ABSENT_LEXICON,
            menuLauncher: ABSENT_MENU_LAUNCHER,
          },
        }
      }
      const conversation = concreteConversation(ctx)
      const shell = inputHub.shell(sessionId)
      const inputTriggers = inputHub.inputTriggers(sessionId)
      const bridge = hostPathBridge()
      const queueEditor = queueEditorFor(sessionId)
      return {
        registerFileIntake: fileIntake,
        openReferencedSession,
        keyboard: shell,
        getStashActions: () => getStashActions(ctx, sessionId, () => {
          if (!sessions.binding(sessionId) || inputHub.draftSuspended(sessionId) || shell.editingQueue
            || inputHub.queueImagesHidden(sessionId) || inputHub.shell(sessionId) !== shell) return undefined
          return shell.sharedDraft
        }, stashRegistration.signal),
        stashRevision,
        addFiles: (files, directories = new Set()) => {
          if (sessions.binding(sessionId) === undefined || inputHub.draftSuspended(sessionId)) return t('file.sessionUnavailable')
          const { phase } = shell.snapshot
          if (phase === 'adjudicating' || phase === 'submitting' || phase === 'sending') {
            return t('attachment.dropBlocked')
          }
          const uploads: File[] = []
          const references: ReferenceInsert[] = []
          for (const file of files) {
            const directory = directories.has(file)
            if (bridge === undefined && directory) return t('attachment.directoryDesktopOnly')
            const path = sessionId.startsWith('zr~') ? '' : bridge?.pathFor(file) ?? ''
            if (directory && path === '') return t('attachment.pathUnavailable')
            if (path === '' || (!directory && isImageMediaType(file.type))) {
              uploads.push(file)
              continue
            }
            // The dropped path stays absolute, so the sent text names the same file after the Session's directory moves.
            // A completed directory chip needs closed quotes; the directory grammar keeps them open for drill.
            const mention = formatFileMention({ path: directory ? `${path}/` : path, kind: 'file' }, false)
            if (mention === undefined) return t('attachment.pathUnsupported')
            const label = workspaceTitleOf(path) || file.name
            references.push({
              source: 'reference', ref: mention, label: directory ? `${label}/` : label,
              appearance: directory ? 'folder' : 'file', clipboardText: mention,
            })
          }
          try {
            // The Host stages uploads for ordinary Sessions only; a subagent continuation's images travel inline.
            const ordinary = sessions.binding(sessionId)?.session.getSnapshot().subagent === null
            const drafts = conversation.createDrafts(sessionId, uploads, ordinary)
            if (!shell.addFiles(references, drafts.map(draft => draft.id))) {
              conversation.releaseDraftAttachments(drafts)
              return t('attachment.dropBlocked')
            }
            return null
          } catch (error: unknown) {
            if (error instanceof UnsupportedImageMediaTypeError) return t('image.unsupportedType')
            return error instanceof Error ? error.message : String(error)
          }
        },
        removeAttachment: (id) => {
          if (shell.removeAttachment(id)) conversation.releaseDraftAttachment(id)
        },
        resolveDraftAttachments: ids => conversation.resolveDraftAttachments(ids),
        retryFileUpload: (id) => {
          if (sessions.binding(sessionId) === undefined || !shell.snapshot.attachmentIds.includes(id)) return
          conversation.retryFileUpload(sessionId, id)
        },
        toggleCommandMenu: inputTriggers === undefined
          ? undefined
          : (selection, composerId) => {
            shell.dismissPopup()
            const snapshot = shell.snapshot
            inputTriggers.toggleSource('command', {
              trigger: '/',
              query: '',
              quoted: false,
              position: snapshot.draft.slice(0, selection.start).trim() === '' ? 'leading' : 'inline',
              span: { ...selection, draftRev: snapshot.draftRev },
            }, composerId)
          },
        stop: () => { stop(sessionId) },
        retry: (failureSeq) => { inputHub.retry(sessionId, failureSeq) },
        queueEditor: queueEditor.actions,
        hooks: {
          queueEdit: queueEditor.view,
          offlineStaging: outbox.availability(sessionId),
          onlineOutboxSend: outbox.onlineSend(sessionId),
          stopShortcut,
          busyEnter: submissionPolicy.busyEnter,
          fileUploads: conversation.fileUploads,
          notices: shell.notices,
          lexicon: shell.lexicon,
          menuLauncher: inputTriggers?.launcher ?? ABSENT_MENU_LAUNCHER,
        },
      }
    },
  }, InputBar)

  slots.inject('main', function* () {
    yield slots.register({
      name: 'main',
      key: 'conversation',
      children: { 'main.conversation': { kind: 'single', scope: 'session-maybe', inject: shellInjected } },
    }, ConversationPanel)
    yield registerConversationRoot()
    yield registerConversationContent()
    yield registerConversationSession()
    yield registerHeader()
    yield registerSessionHeader()
    yield registerComposerBar()
  })

  ctx.plugin(ConversationController, {
    input: inputHub,
    blocks: composerBlocks,
    maxConcurrentFileUploads: fileUploadLimit,
    draftBlock: (id: SessionId) => inputHub.draftSuspended(id) ? t('offline.attachmentsUnsupported') : undefined,
  })
  ctx.plugin(todoDockEntry)
  type OfflineDockInjected = Omit<Parameters<typeof OfflineRows>[0], 'entries'> & {
    hooks: { offlineEntries: ObservableSnapshot<readonly OutboxEntry<OfflinePrompt>[]> }
  }
  function OfflineDock({ useOfflineEntries, ...props }: InjectFace<OfflineDockInjected>) {
    const entries = useOfflineEntries(value => value).filter(showOutboxRow)
    return entries.length === 0 ? null : createElement(OfflineRows, { ...props, entries })
  }
  ctx.plugin(queueDockEntry(queueEditorFor))
  slots.inject('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock', id: 'offline-prompts', order: 19,
    inject: (sessionId: SessionId): OfflineDockInjected => ({
      hooks: { offlineEntries: outbox.queue.snapshotFor(sessionId) },
      labels: outboxLabels(t),
      edit: (id, text, mode, ranges) => outbox.edit(sessionId, id, text, mode, ranges),
      remove: id => outbox.queue.remove(sessionId, id),
      retry: id => outbox.retry(sessionId, id),
    }),
  }, OfflineDock))
}
