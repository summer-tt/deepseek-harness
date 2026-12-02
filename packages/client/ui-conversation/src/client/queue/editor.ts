/** Tab-owned queued-message draft recovered explicitly from an atomic Host transfer. */
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PromptContentPart, SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { bytesToBase64, randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import type { QueueEditBlock, QueueEditDraft, QueueEditorActions, QueueEditView } from '../contract/queue-edit.ts'
import { isImageMediaType } from '../service.ts'
import { queueEditImages } from './edit-images.ts'

const draftPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), index: z.number().int().nonnegative(), text: z.string() }),
  z.object({ type: z.literal('image'), index: z.number().int().nonnegative() }),
])
const modeSchema = z.enum(['queue', 'steer'])
const intentSchema = z.object({
  itemId: z.string().min(1),
  transferId: z.uuidv4(),
  route: z.string().min(1),
  revision: z.number().int().nonnegative(),
  parts: z.array(draftPartSchema).optional(),
  imageRevision: z.uuidv4().optional(),
  images: z.number().int().nonnegative(),
  mode: modeSchema,
  submission: z.object({
    requestId: z.uuidv4(), mode: modeSchema, turn: z.number().int().nonnegative().optional(),
  }).optional(),
})
type Intent = Omit<z.infer<typeof intentSchema>, 'itemId'> & { itemId: MessageId }
type ImagePart = Extract<PromptContentPart, { type: 'image' }>
type Preview = { readonly file: File; readonly url: string }
const EMPTY_EDIT: QueueEditView = { busy: false, canSend: false, canSteer: false }

interface EditorDeps {
  readonly session: Pick<SessionFace, 'sessionId' | 'getSnapshot' | 'subscribe' | 'canUpdateQueue' | 'projections' | 'updateQueue'
    | 'readAttachment' | 'beginSubmission' | 'prompt'>
  readonly canBegin: () => boolean
  readonly canTransfer: () => boolean
  readonly canPrompt: () => boolean
  readonly activeTurn: () => SessionSeq | undefined
  readonly onStart: () => void
  readonly encodeImage: (file: File) => Promise<ImagePart>
  readonly loadImage: (attachment: ImageAttachmentRef) => Promise<string>
  readonly imageStorage?: typeof queueEditImages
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

/** Transfer, draft persistence and idempotent prompt delivery for one Session. */
export class QueueEditor {
  readonly view = createSnapshotStore<QueueEditView>(EMPTY_EDIT)
  readonly actions: QueueEditorActions
  private readonly key: string
  private readonly lifecycle = new AbortController()
  private readonly unbind: () => void
  private intent: Intent | undefined
  private draft: QueueEditDraft | undefined
  private previews: readonly Preview[] = []
  private error: QueueEditView['error']
  private delivery: QueueEditView['delivery']
  private transferCheckedMissing = false
  private busy = false
  private syntheticTextIndex: number | undefined

  /** @param deps - scoped Session, permissions, and browser attachments. */
  constructor(private readonly deps: EditorDeps) {
    this.key = `dsh.queue-edit.v2:${deps.session.sessionId}`
    this.intent = readIntent(this.key)
    this.unbind = deps.session.subscribe(() => { this.update() })
    this.actions = {
      setText: (index, text) => { this.changeBlocks(blocks => blocks.map(block => (
        block.type === 'text' && block.index === index ? { ...block, text } : block
      ))) },
      removeOriginal: (index) => { this.changeBlocks(blocks => blocks.filter(block => block.index !== index)) },
      addImages: (files) => { void this.changeImages(files, false) },
      removeImage: (url) => { void this.changeImages(this.previews.filter(image => image.url !== url).map(image => image.file), true) },
      dismissMissingImages: () => { void this.changeImages([], true) },
      setMode: (mode) => { this.setMode(mode) },
      recover: () => { void this.recover(this.transferCheckedMissing ? false : true) },
      discard: () => { this.discard() },
      send: (mode) => { void this.send(mode) },
      checkResult: () => { void this.checkResult() },
      loadImage: deps.loadImage,
    }
    this.update()
  }

  /** Whether the resident draft is set aside by an active queued-message editor. */
  get ownsComposer(): boolean {
    const route = this.route
    return this.busy || (this.draft !== undefined && (route === undefined || route === this.intent?.route))
  }

  private get inbox(): InboxState | undefined {
    return this.deps.session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
  }

  private get route(): string | undefined { return this.deps.session.getSnapshot().queueRouteIdentity }
  private get imageStorage(): typeof queueEditImages { return this.deps.imageStorage ?? queueEditImages }
  private isDisposed(): boolean { return this.lifecycle.signal.aborted }

  private canTransfer(): boolean {
    return this.deps.canTransfer() && this.deps.session.canUpdateQueue?.() === true
      && queueActionsAvailable(this.deps.session.getSnapshot(), this.inbox)
  }

  private canPrompt(intent: Intent): boolean {
    const state = this.deps.session.getSnapshot()
    return this.route === intent.route && this.deps.canPrompt() && !state.removed && state.openState === 'open'
      && (state.historyAvailability === undefined || state.historyAvailability === 'confirmed')
  }

  private turnForSteer(): SessionSeq | undefined {
    const state = this.deps.session.getSnapshot()
    if (!state.running || (state.sessionId.startsWith('zr~') && state.promptRouteEpoch === undefined)) return undefined
    return this.deps.activeTurn()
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

  private resetPreviews(): void {
    for (const preview of this.previews) URL.revokeObjectURL(preview.url)
    this.previews = []
  }

  private forget(): void {
    const imageRevision = this.intent?.imageRevision
    try { sessionStorage.removeItem(this.key) } catch (_error) { /* A retained record still requires an explicit recovery gesture. */ }
    this.intent = undefined
    this.draft = undefined
    this.error = undefined
    this.delivery = undefined
    this.transferCheckedMissing = false
    this.resetPreviews()
    if (imageRevision !== undefined) void this.releaseImageRecord(imageRevision)
  }

  private async releaseImageRecord(id: string): Promise<void> {
    try { await this.imageStorage.clear(id) } catch (_error) {
      // A file record without a saved draft cannot be reopened by the editor.
    }
  }

  /** Republish permissions and current Turn choices after the owning scope updates them. */
  refresh(): void { if (!this.isDisposed()) this.update() }

  private update(): void {
    const route = this.route
    const intent = this.intent
    const authorized = intent !== undefined && route === intent.route
    const canPrompt = authorized && this.canPrompt(intent)
    const canTransfer = authorized && this.canTransfer()
    const canSend = canPrompt && canTransfer
    const canRecover = canTransfer && this.deps.canBegin() && this.deps.canPrompt()
    this.view.set({
      busy: this.busy, canSend, canRecover, canCheck: canPrompt && this.deps.session.canUpdateQueue?.() === true,
      canSteer: canSend && this.turnForSteer() !== undefined,
      ...((authorized || route === undefined) && this.draft !== undefined ? { draft: this.draft } : {}),
      ...(authorized && this.draft === undefined ? { recovery: intent.parts === undefined ? this.transferCheckedMissing ? 'retry-transfer' : 'transfer' : 'draft' } : {}),
      ...(authorized && intent.submission !== undefined ? { delivery: this.delivery ?? 'unknown' } : {}),
      ...(this.error === undefined ? {} : { error: this.error }),
    })
  }

  /**
   * Persist a random transfer token before asking the Host to remove a pending message.
   * @param itemId - exact queue occurrence chosen by the user.
   * @param revision - displayed queue revision at the gesture.
   * @param confirmed - whether the user confirmed setting aside the ordinary draft.
   * @returns whether the transferred draft opened.
   */
  async begin(itemId: MessageId, revision: number, confirmed: boolean): Promise<boolean> {
    const route = this.route
    const row = this.inbox?.['next-turn'].find(item => item.id === itemId)
    if (!confirmed || this.isDisposed() || this.busy || this.intent !== undefined || !this.deps.canBegin()
      || !this.canTransfer() || !this.deps.canPrompt() || route === undefined || row === undefined || !canEditQueueRow(row)) return false
    this.error = undefined
    if (!this.write({ itemId, transferId: randomUUID(), route, revision, images: 0, mode: 'queue' })) {
      this.update()
      return false
    }
    return this.recover(false)
  }

  private async recover(receiptOnly: boolean): Promise<boolean> {
    const intent = this.intent
    if (this.isDisposed() || this.busy || this.draft !== undefined || intent === undefined || this.route !== intent.route
      || !this.deps.canBegin() || !this.canTransfer() || !this.deps.canPrompt()) return false
    this.error = undefined
    this.busy = true
    this.deps.onStart()
    this.update()
    try {
      const result = await this.deps.session.updateQueue(intent.itemId, {
        kind: 'transferEdit', transferId: intent.transferId, expectedQueueRevision: intent.revision,
        ...(receiptOnly || intent.parts !== undefined ? { receiptOnly: true } : {}),
      })
      if (this.isDisposed()) return false
      if (!result.ok) {
        const code: string = result.error.code
        if (code === 'session/queue-item-not-found' || code === 'session/queue-conflict' || code === 'session/queue-edit-receipt-not-found') {
          // An accepted token replays even if the live row was removed or the queue revision advanced.
          if (intent.parts === undefined && receiptOnly) {
            this.transferCheckedMissing = true
            this.error = 'transfer-missing'
          } else {
            if (intent.parts === undefined) this.forget()
            this.error = 'begin'
          }
        } else this.error = 'unknown'
        return false
      }
      const content = result.value.editContent
      const original = content === undefined ? undefined : editableBlocks(content)
      if (content === undefined || original === undefined) { this.error = 'unknown'; return false }
      const saved = intent.parts === undefined ? undefined : new Map(intent.parts.map(part => [part.index, part]))
      const blocks = saved === undefined ? original : original.flatMap<QueueEditBlock>((block) => {
        const part = saved.get(block.index)
        if (part?.type !== block.type) return []
        return part.type === 'text' ? [part] : [block]
      })
      const files = intent.imageRevision === undefined ? []
        : await this.imageStorage.read(intent.imageRevision).catch((_error: unknown) => undefined)
      if (this.isDisposed() || this.route !== intent.route) return false
      this.syntheticTextIndex = content.some(block => block.type === 'text') ? undefined : content.length
      const restored = files?.length === intent.images ? files : []
      this.previews = restored.map(file => ({ file, url: URL.createObjectURL(file) }))
      this.draft = {
        itemId: intent.itemId, blocks, images: this.imageViews(), lostImages: restored.length !== intent.images, mode: intent.mode,
      }
      if (intent.parts === undefined) this.write({ ...intent, parts: this.savedParts(blocks) })
      return true
    } catch (_error) {
      if (!this.isDisposed()) this.error = 'unknown'
      return false
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.update()
    }
  }

  private savedParts(blocks: readonly QueueEditBlock[]): NonNullable<Intent['parts']> {
    return blocks.map(block => block.type === 'text' ? block : { type: 'image', index: block.index })
  }

  private imageViews(): QueueEditDraft['images'] {
    return this.previews.map(({ file, url }) => ({ name: file.name, url }))
  }

  private changeBlocks(update: (blocks: readonly QueueEditBlock[]) => readonly QueueEditBlock[]): void {
    if (this.busy || this.draft === undefined || this.intent === undefined || this.intent.submission !== undefined) return
    const blocks = update(this.draft.blocks)
    if (this.write({ ...this.intent, parts: this.savedParts(blocks) })) this.draft = { ...this.draft, blocks }
    this.update()
  }

  private setMode(mode: InputSubmitMode): void {
    if (this.busy || this.draft === undefined || this.intent === undefined || this.intent.submission !== undefined
      || (mode === 'steer' && this.turnForSteer() === undefined)) return
    if (this.write({ ...this.intent, mode })) this.draft = { ...this.draft, mode }
    this.update()
  }

  private async changeImages(files: readonly File[], replace: boolean): Promise<void> {
    const intent = this.intent
    const draft = this.draft
    if (this.busy || draft === undefined || intent === undefined || intent.submission !== undefined) return
    if (files.some(file => !isImageMediaType(file.type))) { this.error = 'image'; this.update(); return }
    const next = replace ? files : [...this.previews.map(image => image.file), ...files]
    this.busy = true
    this.error = undefined
    this.update()
    try {
      const { imageRevision: previous, ...current } = intent
      const imageRevision = next.length === 0 ? undefined : randomUUID()
      if (imageRevision !== undefined) await this.imageStorage.write(imageRevision, next)
      if (this.isDisposed() || !this.write({ ...current, images: next.length, imageRevision })) {
        if (imageRevision !== undefined) await this.releaseImageRecord(imageRevision)
        return
      }
      if (previous !== undefined) void this.releaseImageRecord(previous)
      this.resetPreviews()
      this.previews = next.map(file => ({ file, url: URL.createObjectURL(file) }))
      this.draft = { ...draft, lostImages: false, images: this.imageViews() }
    } catch (_error) {
      if (!this.isDisposed()) this.error = 'storage'
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.update()
    }
  }

  private discard(): void {
    const intent = this.intent
    if (this.busy || intent === undefined || this.route !== intent.route || intent.parts === undefined
      || (intent.submission !== undefined && this.delivery !== 'missing')) return
    this.forget()
    this.update()
  }

  private async contentFor(draft: QueueEditDraft): Promise<PromptContentPart[]> {
    const original = draft.blocks.filter(block => block.type !== 'text' || block.index !== this.syntheticTextIndex || block.text !== '')
    const parts = await Promise.all(original.map(async (block): Promise<PromptContentPart> => {
      if (block.type === 'text') return { type: 'text', text: block.text }
      const result = await this.deps.session.readAttachment(block.attachment)
      if (!result.ok) throw result.error
      const { attachment, data } = result.value
      return { type: 'image', mediaType: attachment.mediaType, data: bytesToBase64(data),
        ...attachment.name === undefined ? {} : { name: attachment.name } }
    }))
    return [...parts, ...await Promise.all(this.previews.map(image => this.deps.encodeImage(image.file)))]
  }

  private async send(override?: InputSubmitMode): Promise<void> {
    const draft = this.draft
    const intent = this.intent
    if (this.isDisposed() || this.busy || draft === undefined || intent === undefined || !this.canTransfer() || !this.canPrompt(intent)
      || draft.lostImages || (draft.images.length === 0 && !draft.blocks.some(block => block.type === 'image' || block.text.trim() !== ''))) return
    const mode = intent.submission?.mode ?? override ?? draft.mode
    const turn = intent.submission?.turn as SessionSeq | undefined ?? (mode === 'steer' ? this.turnForSteer() : undefined)
    if (mode === 'steer' && turn === undefined) { this.error = 'turn'; this.update(); return }
    this.busy = true
    this.error = undefined
    this.update()
    let dispatched = false
    let release: (() => void) | undefined
    try {
      const transfer = await this.deps.session.updateQueue(intent.itemId, {
        kind: 'transferEdit', transferId: intent.transferId, expectedQueueRevision: intent.revision, receiptOnly: true,
      })
      if (this.isDisposed()) return
      if (!transfer.ok || transfer.value.editContent === undefined) { this.error = 'transfer-missing'; return }
      const content = await this.contentFor(draft)
      if (this.isDisposed() || !this.canTransfer() || !this.canPrompt(intent)) return
      const requestId = (intent.submission?.requestId ?? randomUUID()) as SessionRequestId
      if (intent.submission === undefined && !this.write({ ...intent, submission: { requestId, mode, turn } })) return
      const echo = this.deps.session.beginSubmission({ requestId, mode, attachments: [],
        text: draft.blocks.filter(block => block.type === 'text').map(block => block.text).join('') })
      release = () => { echo.abandon() }
      dispatched = true
      const result = await this.deps.session.prompt(content, mode, undefined, requestId,
        turn === undefined ? undefined : { startSeq: turn }, mode === 'steer' ? this.deps.session.getSnapshot().promptRouteEpoch : undefined, 'send')
      if (this.isDisposed()) return
      if (result.ok) this.forget()
      else {
        release()
        const code: string = result.error.code
        if (intent.submission === undefined && ['session/attachment-invalid', 'session/model-unavailable', 'session/prompt-turn-unavailable',
          'gateway/bad-request', 'session/agent-busy'].includes(code)) {
          const { submission: _submission, ...editable } = intent
          this.write(editable)
          this.delivery = undefined
          this.error = code === 'session/prompt-turn-unavailable' ? 'turn' : 'send'
        } else this.error = 'unknown'
      }
    } catch (_error) {
      release?.()
      if (!this.isDisposed()) this.error = dispatched ? 'unknown' : 'send'
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.update()
    }
  }

  private async checkResult(): Promise<void> {
    const intent = this.intent
    const submission = intent?.submission
    if (this.isDisposed() || this.busy || intent === undefined || submission === undefined || !this.canPrompt(intent)) return
    this.busy = true
    this.error = undefined
    this.update()
    try {
      const result = await this.deps.session.prompt([], submission.mode, undefined, submission.requestId as SessionRequestId,
        undefined, undefined, 'check')
      if (this.isDisposed()) return
      if (result.ok) this.forget()
      else if (result.error.code === 'session/prompt-receipt-not-found') this.delivery = 'missing'
      else this.error = 'unknown'
    } catch (_error) {
      if (!this.isDisposed()) this.error = 'unknown'
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.update()
    }
  }

  /** Release views and files from memory while preserving the tab's explicit recovery record. */
  dispose(): void {
    if (this.isDisposed()) return
    this.lifecycle.abort()
    this.unbind()
    this.resetPreviews()
  }
}
