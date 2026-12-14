/** Per-Session target-neutral Conversation assembly. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  ISessions, SessionBinding, SessionEventLikeEntry, SessionEventSource, SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import {
  createSnapshotStore, type ObservableSnapshot, type SnapshotStore,
} from '@deepseek-ai/dsh-client-store'
import type {
  ConversationPublication, ConversationViewSnapshotMap,
} from '../contract/conversation.ts'
import type { ConversationHistoryWindow, ConversationSnapshot } from '../contract/snapshot.ts'
import type {
  ConversationPromptSnapshot, RequestPromptInspection, SystemPromptNode,
} from '../contract/request-inspection.ts'
import { inspectRequestPrompt } from '../contract/request-inspection.ts'
import { inspectSystemPrompt, type SystemPromptState } from '../contract/system-prompt.ts'
import { ConversationNodeAssembler, ConversationUpdateError } from './assembler.ts'
import { ConversationEventRegistry } from './event-registry.ts'
import { HistoricalImageCache } from './historical-images.ts'
import { ConversationViewRegistry } from './view-registry.ts'
import { ConversationGroupRegistry } from './group-registry.ts'
import { ConversationInteractionRegistry } from './interaction-registry.ts'
import { UserTextRegistry } from './user-text-registry.ts'

/** Observable faces published for one Session's Conversation assembly. */
export interface ConversationBinding {
  readonly snapshot: ObservableSnapshot<ConversationSnapshot>
  /**
   * Identity-stable source of the latest turn number, undefined unless its start is loaded and it remains open.
   * Turn changes publish synchronously, including without an active View.
   */
  readonly openTurn: ObservableSnapshot<number | undefined>
  /**
   * Add one selected target to the Session's monotonic active set.
   * @param target - registered or subsequently registered Conversation target.
   */
  activate(target: string): void
  /**
   * Resolve one target-owned snapshot source.
   * The first subscriber activates the target unless shell selection already
   * activated it; activation lasts for the remaining Session lifetime.
   * @param target - registered Conversation target.
   * @returns identity-stable source following the target.
   */
  target<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined>
}

class BoundConversation implements ConversationBinding {
  readonly snapshot: SnapshotStore<ConversationSnapshot>
  readonly openTurn: SnapshotStore<number | undefined>
  private readonly targets = new Set<string>()
  private disposed = false
  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()
  private readonly bindingId = randomUUID() as NonNullable<ConversationHistoryWindow['bindingId']>
  private revision = -1
  private history: NonNullable<ConversationSnapshot['history']> = { firstSeq: null, reconciliation: 0 }
  private frame: number | undefined
  private disposeFeed: () => void = () => {}

  constructor(
    private readonly feed: SessionEventSource,
    private readonly assembler: ConversationNodeAssembler,
    private preview?: ConversationNodeAssembler,
  ) {
    this.snapshot = createSnapshotStore(this.currentSnapshot())
    this.openTurn = createSnapshotStore((preview ?? assembler).openTurn())
    const window = feed.getSnapshot()
    if (preview) {
      this.recordWindow(window)
      this.publishSnapshot(false)
    } else this.replace(window)
    this.disposeFeed = feed.subscribe(() => {
      this.accept(feed.getSnapshot())
    })
  }

  target<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined> {
    let source = this.targetSources.get(target)
    if (source === undefined) {
      source = {
        getSnapshot: () => (this.preview ?? this.assembler).snapshot(target),
        subscribe: (listener) => {
          const unsubscribe = this.snapshot.subscribe(listener)
          this.activate(target)
          return unsubscribe
        },
      }
      this.targetSources.set(target, source)
    }
    return source as ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined>
  }

  activate(target: string): void {
    if (this.disposed) return
    this.targets.add(target)
    if (this.preview !== undefined) {
      if (this.preview.snapshot(target) !== undefined) return
      this.replace(this.feed.getSnapshot())
    }
    this.publishing(() => this.assembler.activateTarget(target))
  }

  rebuild(): void {
    if (this.preview) this.replace(this.feed.getSnapshot())
    this.publish(this.assembler.rebuildRegistry())
  }

  dispose(): ConversationNodeAssembler | undefined {
    this.disposed = true
    const settled = this.frame === undefined && this.revision === this.feed.getSnapshot().revision
    this.cancelFrame()
    this.disposeFeed()
    return settled ? this.preview ?? this.assembler : undefined
  }

  private recordWindow(window: SessionEventWindow): void {
    this.revision = window.revision
    this.history = {
      firstSeq: window.entries.find(entry => entry.type === 'event')?.event.seq ?? null,
      reconciliation: this.history.reconciliation + 1,
      bindingId: this.bindingId,
      ...(window.historyEpoch === undefined ? {} : { historyEpoch: window.historyEpoch }),
    }
  }

  private replace(window: SessionEventWindow): void {
    this.recordWindow(window)
    // Never publish a new generation through stores retained by an old reader.
    const replacingPreview = this.preview !== undefined
    this.preview = undefined
    const publication = this.assembler.replaceWindow(window.entries, window.hasMore)
    if (replacingPreview) for (const target of this.targets) this.assembler.activateTarget(target)
    this.publish(publication)
  }

  private extendHistory(entries: readonly SessionEventLikeEntry[], reconcile = false): void {
    const first = entries.find(entry => entry.type === 'event')?.event.seq
    const previous = this.history
    const firstSeq = first === undefined ? previous.firstSeq : Math.min(previous.firstSeq ?? first, first)
    if (firstSeq !== previous.firstSeq || reconcile) {
      this.history = { ...previous, firstSeq, reconciliation: previous.reconciliation + Number(reconcile) }
    }
  }

  private accept(window: SessionEventWindow): void {
    if (window.revision === this.revision) return
    if (this.preview || window.revision !== this.revision + 1 || window.change.kind === 'replace') {
      this.replace(window)
      return
    }
    this.revision = window.revision
    switch (window.change.kind) {
      case 'prepend':
        this.extendHistory(window.change.entries)
        this.publish(this.assembler.prepend(window.change.entries, window.hasMore))
        return
      case 'history-append':
      case 'append': {
        this.extendHistory(window.change.entries, window.change.kind === 'history-append')
        let publication: ConversationPublication = 'none'
        for (const event of window.change.entries) {
          const next = this.assembler.append(event)
          if (next === 'immediate' || publication === 'none') publication = next
        }
        this.publish(publication)
        return
      }
      case 'settle-assistant':
        if (window.change.entry !== undefined) this.extendHistory([window.change.entry])
        this.publish(this.assembler.settleAssistant(
          window.change.attemptId,
          window.change.entry,
        ))
        return
    }
  }

  private publish(publication: ConversationPublication): void {
    if (publication === 'none') {
      if (this.snapshot.getSnapshot().history !== this.history) this.publishSnapshot(false)
      return
    }
    if (publication === 'animation-frame' && typeof requestAnimationFrame === 'function') {
      if (this.frame !== undefined) return
      // Cross three paint opportunities before publishing high-frequency stream updates.
      this.frame = requestAnimationFrame(() => {
        this.frame = requestAnimationFrame(() => {
          this.frame = requestAnimationFrame(() => {
            this.frame = undefined
            this.flush()
          })
        })
      })
      return
    }
    this.cancelFrame()
    this.flush()
  }

  private cancelFrame(): void {
    if (this.frame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frame)
    }
    this.frame = undefined
  }

  private flush(): void {
    this.publishing(() => this.assembler.flush())
  }

  /** Publish an assembler result, including a complete rebuild that the assembler finished before it reported a failure. */
  private publishing(operation: () => boolean): void {
    let changed: boolean
    try {
      changed = operation()
    } catch (error: unknown) {
      if (error instanceof ConversationUpdateError && error.rebuilt) this.publishSnapshot(true)
      throw error
    }
    this.publishSnapshot(changed)
  }

  private publishSnapshot(changed: boolean): void {
    if (changed || this.snapshot.getSnapshot().history !== this.history) this.snapshot.set(this.currentSnapshot())
    this.openTurn.set((this.preview ?? this.assembler).openTurn())
  }

  private currentSnapshot(): ConversationSnapshot {
    return {
      views: this.preview ?? this.assembler,
      activeTargets: (this.preview ?? this.assembler).activityTargets(),
      history: this.history,
    }
  }
}

interface BindingRecord {
  readonly source: SessionBinding
  readonly binding: BoundConversation
  disposeScope: () => void
}

/** Root service owning Conversation registries and per-Session bindings. */
export class UiConversation extends Service {
  /** Registry of event matchers and target snapshot builders. */
  readonly events: ConversationEventRegistry
  /** Registry of target View definitions. */
  readonly views: ConversationViewRegistry
  /** Business grouping rules over already materialized target Nodes. */
  readonly groups: ConversationGroupRegistry
  /** Pure text rules and parser snapshots, independent of durable Session assembly. */
  readonly userText: UserTextRegistry
  /** Plugin-owned handlers for selection and context-menu gestures. */
  readonly interactions: ConversationInteractionRegistry
  /**
   * Build a detached assembler over these registries.
   *
   * A second consumer - a historical reading region, for instance - assembles rows with the
   * same definitions the live window uses, without joining this service's bindings or
   * publishing into them.
   * @returns an assembler owned by the caller.
   */
  createAssembler(): ConversationNodeAssembler {
    return new ConversationNodeAssembler(this.events, this.views, this.groups)
  }

  private previews = new WeakMap<object, ConversationNodeAssembler>()
  private readonly bindings = new WeakMapWithValues<SessionBinding, BindingRecord>()
  private readonly images: HistoricalImageCache

  /**
   * @param ctx - owning Client context.
   * @param sessions - Session Controller object layer.
   */
  constructor(ctx: Context, private readonly sessions: ISessions) {
    super(ctx, 'uiConversation')
    this.events = new ConversationEventRegistry(ctx)
    this.views = new ConversationViewRegistry(ctx)
    this.groups = new ConversationGroupRegistry(ctx, this.views)
    this.userText = new UserTextRegistry(ctx)
    this.interactions = new ConversationInteractionRegistry(ctx)
    this.images = new HistoricalImageCache(ctx, sessions)
    const rebuild = (): void => {
      for (const record of this.bindings.values) record.binding.rebuild()
    }
    let rebuildQueued = false
    const scheduleRebuild = (): void => {
      this.previews = new WeakMap()
      if (rebuildQueued) return
      rebuildQueued = true
      queueMicrotask(() => {
        rebuildQueued = false
        rebuild()
      })
    }
    ctx.effect(() => {
      const disposeEvents = this.events.subscribe(scheduleRebuild)
      const disposeViews = this.views.subscribe(scheduleRebuild)
      const disposeGroups = this.groups.subscribe(scheduleRebuild)
      return () => {
        disposeGroups()
        disposeViews()
        disposeEvents()
        for (const record of [...this.bindings.values]) this.drop(record, true)
      }
    }, 'ui-conversation assembly')
  }

  /**
   * Resolve the Conversation binding for one Controller binding or Session id.
   * @param source - Session binding or identity.
   * @returns stable Conversation binding.
   * @throws if the Session is unknown or its binding is no longer current.
   */
  binding(source: SessionBinding | SessionId): ConversationBinding {
    const sessionId = typeof source === 'string' ? source : source.sessionId
    const owner = typeof source === 'string' ? this.sessions.binding(source) : source
    if (owner === undefined) throw new Error(`uiConversation.binding: unknown session "${sessionId}"`)
    if (this.sessions.binding(sessionId) !== owner) {
      throw new Error(`uiConversation.binding: inactive session "${sessionId}"`)
    }
    const current = this.bindings.get(owner)
    if (current !== undefined) return current.binding
    const key = owner.takeHistoryViewKey?.()
    const binding = new BoundConversation(
      owner.eventSource,
      new ConversationNodeAssembler(this.events, this.views, this.groups),
      key && this.previews.get(key),
    )
    const record: BindingRecord = { source: owner, binding, disposeScope: () => {} }
    this.bindings.set(owner, record)
    const disposeScope = owner.ctx.effect(
      () => () => { this.drop(record, false) },
      'ui-conversation binding',
    )
    record.disposeScope = () => { void disposeScope() }
    return binding
  }

  /**
   * Resolve one Gateway-authorized durable image URL, cached per Session so
   * every Conversation target shares one read and one browser URL.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference from a session event.
   * @returns browser URL valid until the Session binding is released.
   */
  imageUrl(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    return this.images.resolve(sessionId, attachment)
  }

  /**
   * Read a cached durable image URL synchronously when one is available.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference from a session event.
   * @returns current preview or canonical URL, if cached.
   */
  peekImageUrl(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    return this.images.peek(sessionId, attachment)
  }

  /**
   * Adopt an already-displayable URL for one durable reference (see
   * HistoricalImageCache.seed): the transcript node then renders it without a
   * byte round-trip.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference the URL displays.
   * @param url - browser URL to adopt.
   * @returns whether the cache took URL ownership.
   */
  seedImageUrl(sessionId: SessionId, attachment: ImageAttachmentRef, url: string): boolean {
    return this.images.seed(sessionId, attachment, url)
  }

  /**
   * Interpret a system message or surface replacement for target-owned prompt Definitions.
   * @param previous - System facts at the preceding relevant loaded event.
   * @param event - Durable system message or positional replacement.
   * @returns Immutable prompt interpretation at this event.
   */
  inspectSystemPrompt(previous: SystemPromptState | undefined, event: SessionEvent): SystemPromptState {
    return inspectSystemPrompt(previous, event)
  }

  /**
   * Canonicalize one `request/header` event against the previous prompt state
   * and the `system/message` node in force.
   *
   * A pure interpretation shared by the Chat and Trajectory Definitions, exposed
   * as a service method because cross-plugin value imports are forbidden in
   * client bundles.
   * @param previous - prompt recorded by the preceding loaded header, if any.
   * @param event - the `request/header` session event to interpret.
   * @param system - effective prompt after loaded surface replacements, if any.
   * @returns the canonical prompt snapshot and any model-visible change.
   */
  inspectRequestPrompt(
    previous: ConversationPromptSnapshot | undefined,
    event: SessionEvent<'request/header'>,
    system: SystemPromptNode | undefined,
  ): RequestPromptInspection {
    return inspectRequestPrompt(previous, event, system)
  }

  private drop(record: BindingRecord, releaseScope: boolean): void {
    if (this.bindings.get(record.source) !== record) return
    this.bindings.delete(record.source)
    const preview = record.binding.dispose()
    const key = record.source.takeHistoryViewKey?.()
    if (!releaseScope && preview && key) this.previews.set(key, preview)
    if (releaseScope) record.disposeScope()
  }
}
