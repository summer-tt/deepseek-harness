/** Transfers a queued message into the resident composer and delivers it with the queue protocol. */
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PromptContentPart, SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { joinUserTextBlocks, quoteTextOf } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { bytesToBase64, randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import type { AdoptedQueueDraft, QueueEditorActions, QueueEditView } from '../contract/queue-edit.ts'
import type { DraftAttachmentId, SubmitAttachment } from '../contract/input.ts'
import { parseStoredDraft } from '../draft.ts'
import { ConversationError } from '../error.ts'
import { serializePrompt } from '../edited-prompt.ts'
import { queueEditImages } from './edit-images.ts'

type Block = Extract<UserMessage['content'][number], { type: 'text' | 'image' | 'file' }>
type ImagePart = Extract<PromptContentPart, { type: 'image' }>

const modeSchema = z.enum(['queue', 'steer'])
const intentSchema = z.object({
  itemId: z.string().min(1),
  transferId: z.uuidv4(),
  route: z.string().min(1),
  revision: z.number().int().nonnegative(),
  /** Composer text the user reached while editing, so a reload restores it. */
  text: z.string().optional(),
  quotes: z.unknown().optional(),
  /**
   * How many durable images the adoption seated in the composer rail. The
   * references themselves come from the live transfer, so the record keeps the
   * count that distinguishes an adopted edit from a bare transfer.
   */
  adopted: z.number().int().nonnegative().optional(),
  /** Storage revision of images picked while editing; their bytes never reach this record. */
  imageRevision: z.uuidv4().optional(),
  picked: z.number().int().nonnegative(),
  submission: z.object({
    requestId: z.uuidv4(), mode: modeSchema, turn: z.number().int().nonnegative().optional(),
  }).optional(),
})
type QueueDocument = Pick<AdoptedQueueDraft, 'text' | 'quotes'>
type Intent = Omit<z.infer<typeof intentSchema>, 'itemId' | 'quotes'> & {
  itemId: MessageId
  text?: string | undefined
  quotes?: QueueDocument['quotes']
  imageRevision?: string | undefined
}

/** One durable queued image the adoption placed in the composer rail. */
interface AdoptedImage {
  readonly ref: ImageAttachmentRef
  readonly file: File
  readonly part: ImagePart
}

const EMPTY_EDIT: QueueEditView = { active: false, busy: false, canSend: false, canSteer: false, lostImages: false }

/** Resident composer content read back before a transfer is delivered. */
export interface QueueComposerState extends QueueDocument {
  /** Ordered rail ids, images and generic files alike. */
  readonly attachmentIds: readonly DraftAttachmentId[]
  /** A temporary loss of authorization hides the rail without changing the user's selection. */
  readonly imagesHidden?: boolean
  /** Picked images the edit created, so an untouched row keeps its own ordering. */
  readonly images: readonly { readonly id: DraftAttachmentId; readonly file: File }[]
}

/** Host answer to one transfer request. */
type TransferOutcome =
  | { readonly ok: true; readonly content: UserMessage['content'] }
  | { readonly ok: false; readonly code: string }

/** Rail ids an adoption seated, split by origin, and the displaced draft attachments it replaced. */
interface Adoption {
  /** Rail ids carrying the row's own durable images. */
  readonly adopted: readonly DraftAttachmentId[]
  /** Rail ids carrying images restored from the saved edit record. */
  readonly restored: readonly DraftAttachmentId[]
  readonly displaced: readonly DraftAttachmentId[]
}

interface EditorDeps {
  readonly session: Pick<SessionFace, 'sessionId' | 'getSnapshot' | 'subscribe' | 'canUpdateQueue' | 'projections' | 'updateQueue'
    | 'readAttachment' | 'beginSubmission' | 'prompt'>
  readonly canBegin: () => boolean
  readonly canTransfer: () => boolean
  readonly canPrompt: () => boolean
  readonly activeTurn: () => SessionSeq | undefined
  readonly onStart: () => void
  /**
   * Replace the resident composer with the transferred content.
   * @returns the rail ids now carrying it and the ids of the draft it replaced,
   * or undefined when the composer refused the adoption.
   */
  readonly adopt: (draft: AdoptedQueueDraft) => Adoption | undefined
  /** Release draft attachments no longer in the composer; they are revoked and their uploads aborted. */
  readonly release: (ids: readonly DraftAttachmentId[]) => void
  /** Empty the resident composer and release the rail ids this edit created. */
  readonly vacate: (ids: readonly DraftAttachmentId[]) => void
  /** Read the resident composer's text and the images sitting in its rail. */
  readonly composer: () => QueueComposerState
  /** Observe resident composer changes so the recovery record follows the user's edits. */
  readonly observe: (listener: () => void) => () => void
  /**
   * Serialize ordered rail ids exactly as an ordinary draft does: generic files
   * cite their staged upload receipt and an unresolved upload rejects.
   */
  readonly serializeAttachments: (ids: readonly DraftAttachmentId[]) => Promise<readonly SubmitAttachment[]>
  readonly imageStorage?: typeof queueEditImages
}

/**
 * Blocks this tab can represent. An offloaded image has no durable reference to
 * display, and a stored generic file has no client-side read path while the
 * prompt wire accepts only a staged upload receipt, so a row carrying either
 * stays out of the composer instead of silently losing that attachment.
 * Text-only whitespace is not an editable row.
 */
function editableBlocks(content: UserMessage['content']): readonly Block[] | undefined {
  const blocks: Block[] = []
  for (const block of content) {
    if (block.type === 'text') blocks.push(block)
    else if (block.type === 'file') return undefined
    else if (block.type === 'image' && block.offloaded !== true) {
      const { attachment } = block as { attachment?: ImageAttachmentRef }
      if (typeof attachment?.attachmentId !== 'string') return undefined
      blocks.push(block)
    } else return undefined
  }
  if (!blocks.some(block => block.type !== 'text' || block.text.trim() !== '')) return undefined
  return blocks
}

/** Whether two picked sets hold the same files in the same order. */
function sameFiles(left: readonly File[], right: readonly File[]): boolean {
  return left.length === right.length && left.every((file, index) => file === right[index])
}

/** The document a transferred content becomes: its text blocks joined in original order. */
function documentOf(blocks: readonly Block[]): QueueDocument {
  const { text, quoteRanges } = joinUserTextBlocks(blocks.filter(block => block.type === 'text'), '\n')
  if (quoteRanges === undefined) return { text }
  const quotes = quoteRanges.map(({ start, end }) => ({
    offset: start, length: end - start, text: quoteTextOf(text.slice(start, end)),
  }))
  return { text, quotes }
}

function sameDocument(left: QueueDocument, right: QueueDocument): boolean {
  return left.text === right.text && left.quotes?.length === right.quotes?.length
    && (left.quotes ?? []).every(({ offset, length }, i) => {
      const other = right.quotes?.[i]
      return other?.offset === offset && other.length === length
    })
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
  let value: unknown
  try {
    value = JSON.parse(sessionStorage.getItem(key) ?? 'null')
  } catch (_error) {
    // Browser storage may be unavailable or contain incomplete JSON.
    return undefined
  }
  const saved = intentSchema.safeParse(value)
  if (!saved.success) return undefined
  const { quotes, ...intent } = saved.data
  const draft = parseStoredDraft({ text: intent.text, references: [], quotes })
  return { ...intent, itemId: intent.itemId as MessageId, quotes: draft?.quotes }
}

/** Empty edit state for a composer without a bound Session. */
export const noQueueEdit = {
  getSnapshot: (): QueueEditView => EMPTY_EDIT,
  subscribe: () => () => {},
}

/**
 * Transfer, composer adoption, and idempotent delivery for one Session's
 * queued-message edits. The resident composer supplies the text and images;
 * this class owns the queue protocol and the recovery record beside it.
 */
export class QueueEditor {
  /** Transfer, recovery and delivery status for the resident composer. */
  readonly view = createSnapshotStore<QueueEditView>(EMPTY_EDIT)
  /** Gestures available for the pending or adopted queue row. */
  readonly actions: QueueEditorActions
  private readonly key: string
  private readonly lifecycle = new AbortController()
  private readonly unbind: () => void
  private readonly unobserve: () => void
  private intent: Intent | undefined
  /** Durable images the adoption placed in the rail, in original content order. */
  private adopted: readonly AdoptedImage[] = []
  /** Every rail id the adoption created, so leaving the edit releases exactly those. */
  private attached: readonly DraftAttachmentId[] = []

  /**
   * Rail ids carrying the row's own images. A restored picked image is not one
   * of them: it belongs to the draft and must still be serialized on delivery.
   */
  private adoptedIds: readonly DraftAttachmentId[] = []
  /** Whether the resident composer currently holds this edit's document. */
  private occupying = false
  /** A new selection replaces this array, invalidating any pending write for the previous selection. */
  private pickedFiles: readonly File[] = []
  private error: QueueEditView['error']
  private delivery: QueueEditView['delivery']
  private transferCheckedMissing = false
  private lostImages = false
  private busy = false

  /** @param deps - scoped Session, permissions, and resident composer access. */
  constructor(private readonly deps: EditorDeps) {
    this.key = `dsh.queue-edit.v3:${deps.session.sessionId}`
    this.intent = readIntent(this.key)
    this.unbind = deps.session.subscribe(() => { this.update() })
    this.unobserve = deps.observe(() => { this.observeComposer() })
    this.actions = {
      recover: () => { void this.recover(this.transferCheckedMissing ? false : true) },
      discard: () => { this.discard() },
      send: (mode) => { void this.send(mode) },
      checkResult: () => { void this.checkResult() },
      dismissMissingImages: () => { this.dismissMissingImages() },
    }
    this.update()
  }

  /** Whether this edit currently occupies the resident composer. */
  get ownsComposer(): boolean {
    // Only a document the edit itself holds may take the composer's submission
    // gesture. A recovery in flight holds no document: it must never swallow an
    // ordinary draft the user types while Resume or Retry resolves.
    return this.occupying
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

  private forget(): void {
    const imageRevision = this.intent?.imageRevision
    // Only an edit that occupied the composer has a document and rail to leave
    // behind; a text-only row seats no attachments but still owns the document.
    const leaving = this.occupying
    const attached = this.attached
    try { sessionStorage.removeItem(this.key) } catch (_error) { /* The intent no longer gates any gesture. */ }
    this.intent = undefined
    this.pickedFiles = []
    this.adopted = []
    this.adoptedIds = []
    this.attached = []
    this.occupying = false
    this.error = undefined
    this.delivery = undefined
    this.transferCheckedMissing = false
    this.lostImages = false
    if (imageRevision !== undefined) void this.releaseImageRecord(imageRevision)
    if (leaving) this.deps.vacate(attached)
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
    const canSend = canPrompt && canTransfer && !this.lostImages
    const canRecover = canTransfer && this.deps.canBegin() && this.deps.canPrompt()
    // Occupancy follows the document, not the route: a route that changed under
    // a held edit must not republish its content as an ordinary draft.
    const active = this.occupying
    let recovery: QueueEditView['recovery']
    if (authorized && !active) {
      if (intent.adopted !== undefined) recovery = 'draft'
      else recovery = this.transferCheckedMissing ? 'retry-transfer' : 'transfer'
    }
    this.view.set({
      active,
      busy: this.busy,
      canSend,
      canRecover,
      canCheck: canPrompt && this.deps.session.canUpdateQueue?.() === true,
      canSteer: canSend && this.turnForSteer() !== undefined,
      lostImages: this.lostImages,
      ...(recovery === undefined ? {} : { recovery }),
      ...(authorized && intent.submission !== undefined ? { delivery: this.delivery ?? 'unknown' } : {}),
      ...(this.error === undefined ? {} : { error: this.error }),
    })
  }

  /**
   * Keep the recovery record beside the user's edits. The resident composer's
   * own autosave stays off while this edit occupies it, so a reload restores
   * this record explicitly instead of adopting the text as an ordinary draft.
   */
  private observeComposer(): void {
    const intent = this.intent
    if (this.isDisposed() || this.busy || !this.occupying || intent === undefined || intent.submission !== undefined
      || this.route !== intent.route) return
    const composer = this.deps.composer()
    // Images the adoption did not create are the ones the user picked while
    // editing; generic files stay with the draft and are not saved here.
    const adoptedIds = new Set(this.adoptedIds)
    const picked = composer.images.filter(entry => !adoptedIds.has(entry.id)).map(entry => entry.file)
    if (composer.text !== intent.text || composer.quotes !== intent.quotes) {
      if (!this.write({ ...intent, text: composer.text, quotes: composer.quotes })) this.update()
    }
    if (composer.imagesHidden || sameFiles(picked, this.pickedFiles)) return
    this.pickedFiles = picked
    void this.savePicked(picked)
  }

  /**
   * Commit only the latest selection, preserving text and submission changes made during the write.
   * @param files - newly picked images in rail order.
   */
  private async savePicked(files: readonly File[]): Promise<void> {
    const imageRevision = files.length === 0 ? undefined : randomUUID()
    let committed = false
    try {
      if (imageRevision !== undefined) await this.imageStorage.write(imageRevision, files)
      const current = this.intent
      if (this.isDisposed() || current === undefined || !this.occupying || this.pickedFiles !== files) return
      committed = this.write({ ...current, picked: files.length, imageRevision })
      if (!committed) this.update()
      else if (current.imageRevision !== undefined) void this.releaseImageRecord(current.imageRevision)
    } catch (_error) {
      if (!this.isDisposed() && this.pickedFiles === files) { this.error = 'storage'; this.update() }
    } finally {
      if (!committed && imageRevision !== undefined) await this.releaseImageRecord(imageRevision)
    }
  }

  /**
   * Remove one queued message from the Host and adopt its content into the
   * resident composer, discarding the draft that was there.
   * @param itemId - exact queue occurrence chosen by the user.
   * @param revision - displayed queue revision at the gesture.
   * @returns whether the transferred content now occupies the composer.
   */
  async begin(itemId: MessageId, revision: number): Promise<boolean> {
    const route = this.route
    const row = this.inbox?.['next-turn'].find(item => item.id === itemId)
    if (this.isDisposed() || this.busy || this.intent !== undefined || !this.deps.canBegin()
      || !this.canTransfer() || !this.deps.canPrompt() || route === undefined || row === undefined
      || !canEditQueueRow(row)) return false
    this.error = undefined
    if (!this.write({ itemId, transferId: randomUUID(), route, revision, picked: 0 })) {
      this.update()
      return false
    }
    return this.recover(false)
  }

  private async request(itemId: MessageId, revision: number, transferId: string, receiptOnly: boolean): Promise<TransferOutcome> {
    const result = await this.deps.session.updateQueue(itemId, {
      kind: 'transferEdit', transferId, expectedQueueRevision: revision,
      ...receiptOnly ? { receiptOnly: true } : {},
    })
    return result.ok ? { ok: true, content: result.value.editContent ?? [] } : { ok: false, code: result.error.code }
  }

  private async recover(receiptOnly: boolean): Promise<boolean> {
    const intent = this.intent
    if (this.isDisposed() || this.busy || this.occupying || intent === undefined || this.route !== intent.route
      || !this.deps.canBegin() || !this.canTransfer() || !this.deps.canPrompt()) return false
    this.error = undefined
    this.busy = true
    this.deps.onStart()
    this.update()
    try {
      const answered = await this.request(intent.itemId, intent.revision, intent.transferId,
        receiptOnly || intent.adopted !== undefined)
      if (this.isDisposed()) return false
      if (!answered.ok) {
        // An accepted token replays even if the live row was removed or the queue revision advanced.
        if (answered.code === 'session/queue-item-not-found' || answered.code === 'session/queue-conflict'
          || answered.code === 'session/queue-edit-receipt-not-found') {
          if (intent.adopted === undefined && receiptOnly) {
            this.transferCheckedMissing = true
            this.error = 'transfer-missing'
          } else {
            if (intent.adopted === undefined) this.forget()
            this.error = 'begin'
          }
        } else this.error = 'unknown'
        return false
      }
      return await this.adopt(answered.content, intent)
    } catch (_error) {
      if (!this.isDisposed()) this.error = 'unknown'
      return false
    } finally {
      this.busy = false
      if (!this.isDisposed()) this.update()
    }
  }

  /** Put the transferred content into the resident composer under the saved edit. */
  private async adopt(content: UserMessage['content'], intent: Intent): Promise<boolean> {
    const blocks = editableBlocks(content)
    if (blocks === undefined) { this.error = 'unknown'; return false }
    const images: AdoptedImage[] = []
    for (const block of blocks) {
      if (block.type !== 'image') continue
      const read = await this.deps.session.readAttachment(block.attachment)
      if (!read.ok) { this.error = 'image'; return false }
      const bytes = new Uint8Array(read.value.data)
      const file = new File([bytes], block.attachment.name ?? block.attachment.attachmentId,
        { type: block.attachment.mediaType })
      images.push({
        ref: block.attachment, file,
        part: { type: 'image', mediaType: block.attachment.mediaType,
          data: bytesToBase64(read.value.data),
          ...block.attachment.name === undefined ? {} : { name: block.attachment.name } },
      })
    }
    if (this.isDisposed() || this.route !== intent.route) return false
    const stored = intent.imageRevision === undefined ? []
      : await this.imageStorage.read(intent.imageRevision).catch((_error: unknown) => undefined)
    if (this.isDisposed() || this.route !== intent.route) return false
    // A record that is missing or shorter than the saved count cannot restore the draft.
    const restored = stored !== undefined && stored.length === intent.picked ? stored : []
    this.lostImages = restored.length !== intent.picked
    this.adopted = images
    // The adoption notifies synchronously; the rail it seats is this edit's own,
    // so occupancy must already hold when observers run.
    this.occupying = true
    const quotes = intent.quotes === undefined ? {} : { quotes: intent.quotes }
    const adoption = this.deps.adopt({
      ...intent.text === undefined ? documentOf(blocks) : { text: intent.text, ...quotes },
      images: images.map(image => ({ ref: image.ref, file: image.file })),
      picked: restored,
    })
    if (adoption === undefined) {
      this.occupying = false
      this.adopted = []
      this.error = 'unknown'
      return false
    }
    this.attached = [...adoption.adopted, ...adoption.restored]
    this.adoptedIds = adoption.adopted
    // The draft that was in the composer is gone; releasing its rail entries
    // revokes their previews and aborts their uploads.
    if (adoption.displaced.length > 0) this.deps.release(adoption.displaced)
    const composer = this.deps.composer()
    this.pickedFiles = restored
    if (intent.adopted === undefined) {
      this.write({ ...intent, adopted: images.length, text: composer.text, quotes: composer.quotes, picked: restored.length })
    }
    this.error = undefined
    return true
  }

  private discard(): void {
    const intent = this.intent
    if (this.busy || intent === undefined || this.route !== intent.route || intent.adopted === undefined
      || (intent.submission !== undefined && this.delivery !== 'missing')) return
    this.forget()
    this.update()
  }

  /** Drop the images a failed reload left unrestorable so the draft can be delivered again. */
  private dismissMissingImages(): void {
    if (this.busy || !this.lostImages) return
    this.lostImages = false
    this.update()
  }

  /**
   * Build the delivery payload. An untouched transfer keeps its original block
   * order verbatim, including text between images; an edited one serializes the
   * composer rail exactly as an ordinary draft does, so surviving original
   * images, newly picked images, and generic files all reach the prompt.
   */
  private async contentFor(original: UserMessage['content'], composer: QueueComposerState): Promise<PromptContentPart[]> {
    const blocks = editableBlocks(original) ?? []
    const surviving = this.adopted.filter(image => composer.images.some(entry => entry.file === image.file))
    // A rail entry the adoption did not create — a newly picked image or a
    // generic file — is an edit even when the text and every original image
    // survived; replaying the original blocks would silently drop it.
    const adoptedIds = new Set(this.adoptedIds)
    const extras = composer.attachmentIds.filter(id => !adoptedIds.has(id))
    const untouched = extras.length === 0 && sameDocument(composer, documentOf(blocks))
      && surviving.length === this.adopted.length
    if (untouched) {
      return blocks.map((block): PromptContentPart => {
        if (block.type === 'text') return block
        const adopted = this.adopted.find(image => image.ref.attachmentId === block.attachment.attachmentId)
        if (adopted === undefined) {
          throw new ConversationError(`queue edit: adopted image ${block.attachment.attachmentId} is unavailable`,
            'CONVERSATION_QUEUE_IMAGE_UNAVAILABLE')
        }
        return adopted.part
      })
    }
    // Every rail entry the adoption did not create is serialized by the
    // ordinary draft path, which cites a settled upload receipt for a generic
    // file and refuses one that is still uploading.
    const picked = composer.attachmentIds.filter(id => !adoptedIds.has(id))
    const serialized: PromptContentPart[] = picked.length === 0
      ? []
      : (await this.deps.serializeAttachments(picked)).map(part => part.type === 'file'
        ? { type: 'file' as const, receiptId: part.receiptId as Extract<PromptContentPart, { type: 'file' }>['receiptId'] }
        : part)
    const prompt = composer.quotes === undefined ? { text: composer.text } : serializePrompt(composer)
    return [
      ...surviving.map(image => image.part),
      ...serialized,
      ...prompt.text.trim() === '' ? [] : [{ type: 'text' as const, ...prompt }],
    ]
  }

  private async send(override?: InputSubmitMode): Promise<void> {
    const intent = this.intent
    if (this.isDisposed() || this.busy || intent === undefined || !this.occupying || this.lostImages) return
    // A transferred row may only leave through the queue protocol: a changed
    // route or permission refuses here instead of degrading into an ordinary
    // prompt under a fresh request id. The published `canSend` gate is what
    // tells the user it is waiting for the queue route to return.
    if (!this.canTransfer() || !this.canPrompt(intent)) return
    const composer = this.deps.composer()
    if (composer.text.trim() === '' && composer.images.length === 0) return
    const mode = intent.submission?.mode ?? override ?? 'queue'
    const turn = intent.submission?.turn as SessionSeq | undefined ?? (mode === 'steer' ? this.turnForSteer() : undefined)
    if (mode === 'steer' && turn === undefined) { this.error = 'turn'; this.update(); return }
    this.busy = true
    this.error = undefined
    this.update()
    let dispatched = false
    let abandon: (() => void) | undefined
    try {
      const replayed = await this.request(intent.itemId, intent.revision, intent.transferId, true)
      if (this.isDisposed()) return
      // The receipt proves the row was really transferred and supplies its
      // original blocks. Without it nothing may be delivered: a send here would
      // admit a new prompt while the queue row's fate is still unknown.
      if (!replayed.ok) {
        this.error = replayed.code === 'session/queue-edit-receipt-not-found' || replayed.code === 'session/queue-item-not-found'
          ? 'transfer-missing'
          : 'unknown'
        return
      }
      const content = await this.contentFor(replayed.content, composer)
      if (this.isDisposed() || !this.canTransfer() || !this.canPrompt(intent)) return
      const requestId = (intent.submission?.requestId ?? randomUUID()) as SessionRequestId
      if (this.intent?.transferId !== intent.transferId) return
      if (intent.submission === undefined && !this.write({ ...this.intent, submission: { requestId, mode, turn } })) return
      const prompt = joinUserTextBlocks(content.filter(block => block.type === 'text'), '\n')
      const echo = this.deps.session.beginSubmission({ requestId, mode, attachments: [], ...prompt })
      abandon = () => { echo.abandon() }
      dispatched = true
      const result = await this.deps.session.prompt(content, mode, undefined, requestId,
        turn === undefined ? undefined : { startSeq: turn }, mode === 'steer' ? this.deps.session.getSnapshot().promptRouteEpoch : undefined, 'send')
      if (this.isDisposed()) return
      if (result.ok) this.forget()
      else {
        abandon()
        const code: string = result.error.code
        if (intent.submission === undefined && ['session/attachment-invalid', 'session/model-unavailable', 'session/prompt-turn-unavailable',
          'gateway/bad-request', 'session/agent-busy'].includes(code)) {
          const { submission: _submission, ...editable } = this.intent
          this.write(editable)
          this.delivery = undefined
          this.error = code === 'session/prompt-turn-unavailable' ? 'turn' : 'send'
        } else this.error = 'unknown'
      }
    } catch (_error) {
      abandon?.()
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

  /** Stop observing the composer while preserving the tab's explicit recovery record. */
  dispose(): void {
    if (this.isDisposed()) return
    this.lifecycle.abort()
    this.unbind()
    this.unobserve()
  }
}
