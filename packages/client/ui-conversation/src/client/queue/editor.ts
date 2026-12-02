/** One tab's queue edit state for a retained Session. The Host owns the queue and its hold. */
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PromptContentPart, QueueEditContentPart } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import type { QueueEditBlock, QueueEditDraft, QueueEditorActions, QueueEditView } from '../contract/queue-edit.ts'
import { isImageMediaType } from '../service.ts'

const draftPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), index: z.number().int().nonnegative(), text: z.string() }),
  z.object({ type: z.literal('image'), index: z.number().int().nonnegative() }),
])
const intentSchema = z.object({
  itemId: z.string().min(1),
  editId: z.uuidv4(),
  route: z.string().min(1),
  parts: z.array(draftPartSchema).optional(),
  lostImages: z.boolean().optional(),
  settling: z.enum(['commit', 'cancel']).optional(),
})
type Intent = Omit<z.infer<typeof intentSchema>, 'itemId'> & { itemId: MessageId }
type Settlement = NonNullable<Intent['settling']>
interface EditorDeps {
  readonly session: Pick<SessionFace, 'sessionId' | 'getSnapshot' | 'subscribe' | 'canUpdateQueue' | 'projections' | 'updateQueue'>
  readonly canBegin: () => boolean
  readonly onStart: () => void
  readonly encodeImage: (file: File) => Promise<Extract<PromptContentPart, { type: 'image' }>>
  readonly loadImage: (attachment: ImageAttachmentRef) => Promise<string>
}

/** Absent for an empty, unsupported, or wire-redacted prompt. */
function editableBlocks(content: UserMessage['content']): readonly QueueEditBlock[] | undefined {
  const blocks: QueueEditBlock[] = []
  for (const [index, block] of content.entries()) {
    if (block.type === 'text') blocks.push({ type: 'text', index, text: block.text })
    else if (block.type === 'image' && block.offloaded !== true) {
      const { attachment } = block as { attachment?: ImageAttachmentRef }
      if (typeof attachment?.attachmentId !== 'string') return undefined
      blocks.push({ type: 'image', index, attachment })
    } else return undefined
  }
  if (!blocks.some(block => block.type === 'image' || block.text.trim() !== '')) return undefined
  if (blocks.some(block => block.type === 'text')) return blocks
  return [...blocks, { type: 'text', index: content.length, text: '' }]
}

/**
 * Check enhanced edit eligibility against the wire queue row.
 * @param row - authoritative next-turn row.
 * @returns whether this tab can represent the complete original payload.
 */
export function canEditQueueRow(row: UserMessage): boolean {
  return row.source.kind === 'user' && editableBlocks(row.content) !== undefined
}

/**
 * Availability for mutations that use a versioned queue snapshot.
 * @param session - currently published Session snapshot.
 * @param inbox - currently published inbox projection.
 * @returns whether enhanced queue commands may use this snapshot.
 */
export function queueActionsAvailable(session: ReturnType<SessionFace['getSnapshot']>, inbox: InboxState | undefined): boolean {
  return session.queueActionsAvailable === true && session.openState === 'open'
    && (session.historyAvailability === undefined || session.historyAvailability === 'confirmed')
    && !session.removed && (session.subagent === null || session.subagent.address.mode === 'continuable')
    && inbox?.queueRevision !== undefined
}

function readIntent(key: string): Intent | undefined {
  try {
    const raw = sessionStorage.getItem(key)
    if (raw === null) return undefined
    const saved = intentSchema.safeParse(JSON.parse(raw))
    return saved.success ? { ...saved.data, itemId: saved.data.itemId as MessageId } : undefined
  } catch (_error) { /* Browser storage may be unavailable or contain incomplete data. */ }
}

/** Empty edit state for a composer without a bound Session. */
export const noQueueEdit = {
  getSnapshot: (): QueueEditView => EMPTY_EDIT,
  subscribe: () => () => {},
}
const EMPTY_EDIT: QueueEditView = { busy: false, canSettle: false }

/** Browser ownership, recovery, and RPC settlement for one queue editor. */
export class QueueEditor {
  readonly view = createSnapshotStore<QueueEditView>({ busy: false, canSettle: false })
  readonly actions: QueueEditorActions
  private readonly key: string
  private intent: Intent | undefined
  private draft: QueueEditDraft | undefined
  private error: QueueEditView['error']
  private busy = false
  private readonly lifecycle = new AbortController()

  private isDisposed(): boolean { return this.lifecycle.signal.aborted }
  private settlementRevision: number | undefined
  private beginRevision: number | undefined
  private syntheticTextIndex: number | undefined
  private readonly inboxSource: ReturnType<SessionFace['projections']['faceOf']>
  private readonly unbind: () => void

  /** @param deps - Session-bound actions and browser attachment helpers. */
  constructor(private readonly deps: EditorDeps) {
    this.key = `dsh.queue-edit.v1:${deps.session.sessionId}`
    this.intent = readIntent(this.key)
    this.inboxSource = deps.session.projections.faceOf('inbox')
    const inboxOff = this.inboxSource.subscribe(() => { this.reconcile() })
    const sessionOff = deps.session.subscribe(() => { this.reconcile() })
    this.unbind = () => { inboxOff(); sessionOff() }
    this.actions = {
      setText: (index, text) => { this.changeBlocks(blocks => blocks.map(block => (
        block.type === 'text' && block.index === index ? { ...block, text } : block
      ))) },
      removeOriginal: (index) => { this.changeBlocks(blocks => blocks.filter(block => block.index !== index)) },
      addImages: (files) => { this.addImages(files) },
      removeImage: (url) => { this.removeImage(url) },
      cancel: () => { void this.finish('cancel') },
      commit: () => { void this.finish('commit') },
      checkResult: () => {
        const kind = this.intent?.settling
        if (kind !== undefined) void this.finish(kind)
      },
      dismiss: () => { this.dismiss() },
      loadImage: deps.loadImage,
    }
    this.reconcile()
  }

  /** Whether normal submissions must wait for the editor to release its slot. */
  get ownsComposer(): boolean {
    const route = this.route
    return this.busy || this.settlementRevision !== undefined || (this.draft !== undefined
      && (route === undefined || route === this.intent?.route))
  }

  private get inbox(): InboxState | undefined { return this.inboxSource.getSnapshot() as InboxState | undefined }

  private get route(): string | undefined { return this.deps.session.getSnapshot().queueRouteIdentity }

  private isAvailable(): boolean {
    return this.deps.session.canUpdateQueue?.() === true && queueActionsAvailable(this.deps.session.getSnapshot(), this.inbox)
  }

  private matchesHold(intent: Intent, revision: number | undefined): boolean {
    const inbox = this.inbox
    return inbox?.queueEdit?.itemId === intent.itemId && (revision === undefined || (inbox.queueRevision ?? -1) >= revision)
  }

  private write(intent: Intent): boolean {
    try {
      sessionStorage.setItem(this.key, JSON.stringify(intent))
      this.intent = intent
      return true
    } catch (_error) {
      this.error = 'storage'
      return false
    }
  }

  private clear(): void {
    try { sessionStorage.removeItem(this.key) } catch (_error) { /* An orphaned record still requires Host ownership validation. */ }
    this.intent = undefined
    this.settlementRevision = undefined
    this.clearDraft()
  }

  private clearDraft(): void {
    for (const image of this.draft?.images ?? []) URL.revokeObjectURL(image.url)
    this.draft = undefined
    this.beginRevision = undefined
    this.syntheticTextIndex = undefined
  }

  private reconcile(): void {
    const intent = this.intent
    if (!this.busy && intent !== undefined) {
      const route = this.route
      const inbox = this.inbox
      if (route !== undefined && route !== intent.route) {
        this.clear()
        this.error = undefined
      } else if (route === intent.route && this.isAvailable() && inbox !== undefined) {
        const held = inbox.queueEdit?.itemId === intent.itemId
        const revision = inbox.queueRevision ?? -1
        if (this.settlementRevision !== undefined && revision >= this.settlementRevision) {
          this.clear()
          this.error = undefined
        } else if (intent.settling !== undefined && this.settlementRevision === undefined) {
          this.error ??= 'unknown'
        } else if (intent.settling === undefined && !held && revision >= (this.beginRevision ?? 0)) {
          if (this.draft !== undefined) this.error = 'stale'
          else if (inbox.queueEdit !== undefined || !inbox['next-turn'].some(row => row.id === intent.itemId)) this.clear()
        }
      }
    }
    this.publish()
  }

  private publish(): void {
    const intent = this.intent
    const owned = intent !== undefined && this.route === intent.route
    const held = owned && this.matchesHold(intent, this.beginRevision)
    this.view.set({
      busy: this.busy || this.settlementRevision !== undefined,
      canSettle: held && this.error !== 'stale' && this.isAvailable() && this.settlementRevision === undefined,
      ...(owned ? { ownedItem: intent.itemId } : {}),
      ...(owned && intent.settling !== undefined && this.settlementRevision === undefined ? {
        retryKind: intent.settling,
        canCheckResult: this.isAvailable(),
      } : {}),
      ...((owned || this.route === undefined) && this.draft !== undefined ? { draft: this.draft } : {}),
      ...(this.error === undefined ? {} : { error: this.error }),
    })
  }

  /**
   * Persist ownership before asking the Host to hold the row; resume explicitly revalidates an existing token.
   * @param itemId - queue row addressed by the user's gesture.
   * @param revision - displayed queue revision before that gesture.
   * @param confirmed - whether the user accepted setting aside the ordinary draft.
   * @returns whether the editor opened.
   */
  async begin(itemId: MessageId, revision: number, confirmed: boolean): Promise<boolean> {
    if (this.isDisposed() || this.ownsComposer || this.settlementRevision !== undefined || !this.isAvailable()
      || !this.deps.canBegin() || this.intent?.settling !== undefined) return false
    const route = this.route
    const inbox = this.inbox
    if (route === undefined || inbox?.queueRevision === undefined) return false
    const held = inbox.queueEdit?.itemId
    const existing = held === itemId && this.intent?.route === route && this.intent.itemId === itemId ? this.intent : undefined
    const row = inbox['next-turn'].find(row => row.id === itemId)
    if (!confirmed || (held !== undefined && (held !== itemId || existing === undefined))
      || row === undefined || (held === undefined && !canEditQueueRow(row))) return false
    const intent = existing ?? { itemId, editId: randomUUID(), route }
    this.error = undefined
    if (!this.write(intent)) { this.publish(); return false }
    this.busy = true
    this.deps.onStart()
    this.publish()
    try {
      const result = await this.deps.session.updateQueue(itemId, { kind: 'beginEdit', editId: intent.editId, expectedQueueRevision: revision })
      if (this.isDisposed()) return false
      if (!result.ok) {
        this.error = result.error.code === 'session/queue-item-not-found' || result.error.code === 'session/queue-conflict'
          || result.error.code === 'session/queue-unsupported' ? 'begin' : 'unknown'
        if (this.error === 'begin') this.clear()
        return false
      }
      const content = result.value.editContent
      const original = content === undefined ? undefined : editableBlocks(content)
      if (content === undefined || original === undefined) { this.error = 'unknown'; return false }
      this.syntheticTextIndex = content.some(block => block.type === 'text') ? undefined : content.length
      const parts = intent.parts
      const byIndex = parts === undefined ? undefined : new Map(parts.map(part => [part.index, part]))
      const blocks = byIndex === undefined ? original : original.flatMap<QueueEditBlock>((block) => {
        const saved = byIndex.get(block.index)
        if (saved?.type !== block.type) return []
        return saved.type === 'text' ? [saved] : [block]
      })
      this.beginRevision = result.value.queueRevision
      this.draft = { itemId, blocks, images: [], lostImages: intent.lostImages === true }
      const { settling: _settling, ...resumed } = intent
      this.write(resumed)
      return true
    } catch (_error) {
      if (!this.isDisposed()) this.error = 'unknown'
      return false
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.reconcile()
    }
  }

  private save(draft: QueueEditDraft): void {
    if (this.busy || this.isDisposed() || this.intent === undefined || this.intent.settling !== undefined || this.error === 'stale') return
    this.draft = draft
    this.write({
      ...this.intent,
      parts: draft.blocks.map(block => block.type === 'text' ? block : { type: 'image', index: block.index }),
      lostImages: draft.lostImages || draft.images.length > 0,
    })
    this.publish()
  }

  private changeBlocks(update: (blocks: readonly QueueEditBlock[]) => readonly QueueEditBlock[]): void {
    if (this.draft !== undefined) this.save({ ...this.draft, blocks: update(this.draft.blocks) })
  }

  private addImages(files: readonly File[]): void {
    if (this.busy || this.isDisposed() || this.draft === undefined || this.intent?.settling !== undefined
      || this.error === 'stale' || files.length === 0) return
    if (files.some(file => !isImageMediaType(file.type))) {
      this.error = 'image'
      this.publish()
      return
    }
    this.error = undefined
    const images = files.map(file => ({ file, url: URL.createObjectURL(file) }))
    this.save({ ...this.draft, images: [...this.draft.images, ...images], lostImages: false })
  }

  private removeImage(url: string): void {
    if (this.busy || this.isDisposed() || this.draft === undefined || this.intent?.settling !== undefined || this.error === 'stale') return
    const images = this.draft.images.filter(image => image.url !== url)
    if (images.length === this.draft.images.length) return
    URL.revokeObjectURL(url)
    this.save({ ...this.draft, images })
  }

  private dismiss(): void {
    if (this.busy || this.draft === undefined) return
    if (this.error === 'stale') {
      this.clear()
      this.error = undefined
      this.publish()
    } else if (this.draft.lostImages) {
      this.error = undefined
      this.save({ ...this.draft, lostImages: false })
    }
  }

  private async finish(kind: Settlement): Promise<void> {
    const intent = this.intent
    const draft = this.draft
    if (this.isDisposed() || this.busy || intent === undefined || this.route !== intent.route || !this.isAvailable()
      || this.settlementRevision !== undefined) return
    const retry = intent.settling !== undefined
    const held = this.matchesHold(intent, this.beginRevision)
    if (retry ? intent.settling !== kind : draft === undefined || !held || this.error === 'stale') return
    const checkOnly = kind === 'commit' && retry && (draft === undefined || !held)
    const payload = kind === 'commit' && !checkOnly ? draft : undefined
    if (payload !== undefined && (payload.lostImages || (!payload.blocks.some(block => block.type === 'image' || block.text.trim() !== '')
      && payload.images.length === 0))) return
    this.error = undefined
    this.busy = true
    this.publish()
    let dispatched = false
    try {
      const content: QueueEditContentPart[] = []
      if (payload !== undefined) {
        for (const block of payload.blocks) {
          if (block.type === 'image') content.push({ type: 'queue-image', index: block.index })
          else if (block.index !== this.syntheticTextIndex || block.text !== '') content.push({ type: 'text', text: block.text })
        }
        content.push(...await Promise.all(payload.images.map(image => this.deps.encodeImage(image.file))))
      }
      if (this.isDisposed()) return
      if (!this.isAvailable() || this.route !== intent.route || (!retry && !this.matchesHold(intent, this.beginRevision))) {
        this.error = retry ? 'unknown' : kind
        return
      }
      // For a reloaded commit, an empty payload returns an existing receipt or is rejected without mutating a held item.
      const action = kind === 'commit'
        ? { kind: 'commitEdit' as const, editId: intent.editId, content }
        : { kind: 'cancelEdit' as const, editId: intent.editId }
      if (!retry && !this.write({ ...intent, settling: kind })) return
      dispatched = true
      const result = await this.deps.session.updateQueue(intent.itemId, action)
      if (this.isDisposed()) return
      if (result.ok && result.value.queueRevision !== undefined) {
        this.settlementRevision = result.value.queueRevision
        this.clearDraft()
      } else if (!result.ok) {
        const code = result.error.code
        if (code === 'session/queue-item-not-found' || code === 'session/queue-conflict'
          || code === 'session/attachment-invalid' || code === 'session/model-unavailable' || code === 'gateway/bad-request') {
          const { settling: _settling, ...editable } = intent
          this.write(editable)
          this.error = kind
        } else this.error = 'unknown'
      } else this.error = 'unknown'
    } catch (_error) {
      if (!this.isDisposed()) this.error = dispatched || retry ? 'unknown' : kind
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.reconcile()
    }
  }

  /** Release previews and subscriptions while leaving the Host hold and browser recovery record intact. */
  dispose(): void {
    if (this.isDisposed()) return
    this.lifecycle.abort()
    this.unbind()
    this.clearDraft()
  }
}
