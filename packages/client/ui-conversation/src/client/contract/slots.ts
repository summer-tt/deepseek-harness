/** Target-neutral Conversation slot declarations and composed component props. */
import type { ReactNode, RefObject } from 'react'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/client'
import type { FileDragActions, ImageLightboxLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  MaybeSnapshotSelectorHook, ObservableSnapshot, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-store'
import type {
  ChildrenDecl, ComposerReadingMap, FactoryComponentPropsOf, FactoryLocalComponentPropsOf,
  InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { ComposerBlock } from './composer-blocks.ts'
import type { StashActions } from '../stash.ts'
import type { DraftAttachmentId, InputActions, InputNotice, InputTriggerLauncher, InputState } from './input.ts'
import type { ComposerKeyboard, ComposerOccurrenceId, DraftSnapshot, EditSelection } from './draft-editor.ts'
import type { SessionlessDraftEditorProps } from './draft-editor.ts'
import type { createConversationStore } from '../stores.ts'
import type { BusyEnterBehavior } from './composer-submission.ts'
import type { ConversationSnapshot } from './snapshot.ts'
import type { ConversationFocus, ConversationViewRequest, ViewTab } from './views.ts'
import type { UserTextDocumentInput, UserTextEvaluator, UserTextId, UserTextNode } from './user-text.ts'
import type { ConversationFocusTarget } from '../focus-targets.ts'
import type { HeroNavigationSurface } from '../hero-navigation.ts'

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    /** Session Header More menu, independent of Session-row and title context actions. */
    sessionHeader: { readonly sessionId: SessionId }
  }
}

/** Browser-owned draft attachment that has not crossed the durable Host boundary. */
export type ComposerAttachment = ComposerImageAttachment | ComposerFileAttachment

/**
 * Browser-owned image. An ordinary Session's draft uploads it to the Host as
 * soon as it is added, and the prompt cites the receipt; a subagent
 * continuation's draft base64-encodes it into the prompt at send time.
 */
export interface ComposerImageAttachment {
  kind: 'image'
  id: DraftAttachmentId
  file: File
  previewUrl: string
  /** Intrinsic pixel width, filled asynchronously by the intake header probe. */
  width?: number
  /** Intrinsic pixel height, filled asynchronously by the intake header probe. */
  height?: number
}

/** Browser-owned generic file whose bytes upload to the Host as soon as it is picked. */
export interface ComposerFileAttachment {
  kind: 'file'
  id: DraftAttachmentId
  file: File
}

/**
 * Upload lifecycle of one draft that uploads when it is added, not on send:
 * every file draft, and every image draft of an ordinary Session. A failed
 * upload the Host refused keeps the attachment refusal `reason`, because
 * retrying the same bytes cannot succeed.
 */
export type DraftFileUpload =
  | { readonly status: 'uploading'; readonly loaded: number; readonly total?: number }
  | { readonly status: 'ready'; readonly receiptId: FileUploadReceiptId; readonly file: FileAttachmentRef }
  | { readonly status: 'ready'; readonly receiptId: FileUploadReceiptId }
  | { readonly status: 'error'; readonly message: string; readonly reason?: string; readonly autoRetry?: 'syncing' | 'local' }

/** Per-draft upload states keyed by draft attachment id. */
export type DraftFileUploads = Readonly<Record<string, DraftFileUpload>>

/** Input state handed to the optional attachment presentation plugin. */
export interface ComposerAttachmentsOwnerProps {
  /** Main Hero only. Capture the editor selection before opening an image and return its focus restorer. */
  rememberHeroComposer?: () => () => void
  /** Browser-owned draft attachments in input order. */
  attachments: readonly ComposerAttachment[]
  /** Whether a document-level file drop may add attachments now. */
  canAcceptDrop: boolean
  /**
   * Add one dropped batch through the composer's validation path.
   * @param files - dropped, pasted, or picked browser files in source order.
   * @param directories - members of `files` the drop source identified as directories.
   */
  onAddFiles: (files: readonly File[], directories?: ReadonlySet<File>) => void
  /** Remove one draft attachment through the Conversation service. */
  onRemoveAttachment: (id: DraftAttachmentId) => void
  /** Current per-draft upload states for file-kind attachments. */
  uploads: DraftFileUploads
  /** Restart one failed file upload. */
  onRetryFile: (id: DraftAttachmentId) => void
  /**
   * Explain one upload the Host refused; such a draft cannot be retried and
   * stays until it is removed.
   * @param reason - the refusal `reason` the failed upload carries.
   * @returns localized text naming the limit or the way out.
   */
  uploadFailureText: (reason: string) => string
  /** Display-ready limits for the drop invitation. */
  dropLimits?: { readonly count: number; readonly size: string } | undefined
}

/**
 * One image inside a message record: a durable admitted reference, or the
 * local preview of a submission echo whose admission is still in flight.
 */
export type MessageImageSource =
  | {
    readonly attachment: ImageAttachmentRef
    /** Presentation-only name for the thumbnail and lightbox; loading uses the original reference. */
    readonly label?: string
  }
  | {
    readonly preview: {
      /** Browser-owned preview URL (lifecycle stays with the submitter). */
      readonly url: string
      readonly name?: string
      /** Intrinsic pixel width, when the intake probe has resolved it. */
      readonly width?: number
      /** Intrinsic pixel height, when the intake probe has resolved it. */
      readonly height?: number
    }
  }

/** Durable image loader with an optional synchronous cache read. */
export type MessageImageLoader = ((attachment: ImageAttachmentRef) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined
}

/** Message image group handed to the optional attachment presentation plugin. */
export interface MessageImagesOwnerProps {
  /** Durable references or submission-echo previews in source order. */
  images: readonly MessageImageSource[]
  /** Gateway-authorized image URL loader for the durable arm. */
  loadImage: MessageImageLoader
  /** Horizontal placement inside the owning record. */
  align: 'start' | 'end'
  /** Force every image into the compact message-attachment tile size. */
  compact?: boolean
  /** Fixed, uncropped thumbnail for an attachment list row. */
  thumbnail?: boolean
}

/** Message-image strings the owner resolves from its own locale namespace. */
export interface MessageImageLabels {
  /** Fallback display name for an unnamed image. */
  image: string
  /** Thumbnail tooltip inviting the original-image preview. */
  open: string
  /** Accessible thumbnail label; receives the image's display name. */
  openNamed: (label: string) => string
  /** Loading placeholder shown until bytes resolve. */
  loading: string
  /** Retry-control label shown when the load fails. */
  loadFailed: string
  /** Lightbox strings forwarded to the opened preview. */
  lightbox: ImageLightboxLabels
}

/** Root-scoped image gallery input with explicit reading authority and optional caller copy. */
export interface MessageImagesContentInput extends MessageImagesOwnerProps {
  readonly labels?: MessageImageLabels
}

/** Transform inputs and independently controlled rendering behavior. */
export interface UserTextInput extends UserTextDocumentInput {
  /** Enable renderer-owned reference actions; omitted values keep references read-only. */
  readonly interactive?: boolean
  /** Use CSS single-line overflow ellipsis without shortening source text. */
  readonly ellipsis?: boolean
}

/** Rule invalidation and document evaluation supplied by the data layer. */
export interface UserTextInjected {
  hooks: { userTextRevision: ObservableSnapshot<number> }
  /** Each invocation creates a caller-owned data-layer cache without registry subscriptions. */
  createUserTextEvaluator: () => UserTextEvaluator
  /** Report a failed rule while the original text remains visible. */
  reportTransformFailure: (error: unknown) => void
}

/** JSON-only owner data common to every business text node. */
export interface UserTextNodeOwnerProps {
  readonly raw: string
  readonly interactive: boolean
}

/** Complete props for the selected business node, including its Session scope. */
export type UserTextNodeProps<Id extends UserTextId = UserTextId> =
  PropsRuntime<'conversation.user.text.node', Id>

/** Selector hook over the current Session's assembled Conversation. */
export type UseConversation = SnapshotSelectorHook<ConversationSnapshot>
/** Selector hook over the registered Conversation View roster. */
export type UseConversationViews = SnapshotSelectorHook<readonly ViewTab[]>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    /** Parse one original text and render its business nodes through the owned keyed Slot. */
    'conversation.user.text': {
      scope: 'session'
      props: UserTextInput
      inject: UserTextInjected
      children: {
        'conversation.user.text.node': { kind: 'keyed'; scope: 'session'; inline: true }
      }
    }
    /** Official reusable gallery, with explicit authorized loading and optional caller copy. */
    'conversation.images.content': {
      scope: 'root'
      props: MessageImagesContentInput
      inject: { readonly fileDrag: FileDragActions }
      locale: 'conversation'
    }
  }

  interface SlotMap {
    /** One business-owned inline renderer for a pure JSON text node. */
    'conversation.user.text.node': {
      kind: 'keyed'
      scope: 'session'
      inline: true
      owner: UserTextNodeOwnerProps
      keyProps: { [Id in UserTextId]: { node: UserTextNode<Id> } }
    }
    /** Conversation shell beneath its root-scoped main-panel entry. */
    'main.conversation': { kind: 'single'; scope: 'session-maybe'; inject: ConversationShellInjected }
    /** Strict per-Session Conversation body. */
    'conversation.session': {
      kind: 'single'
      scope: 'session'
      owner: { view?: string; occurrence?: ConversationContentInputProps['variant'] }
    }
    /** Resident navigation container, including when no Session is selected. */
    'conversation.header': { kind: 'single'; scope: 'session-maybe' }
    /** Strict per-Session title, actions, and View navigation. */
    'conversation.session.header': {
      kind: 'single'
      scope: 'session'
      owner: {
        /** Parent-owned visibility shared with the header container styling. */
        hideChrome: boolean
      }
    }
    /** Optional replacement for one Session breadcrumb title; overlays must portal because the title area clips overflow. */
    'conversation.session.header.lineage': {
      kind: 'single'
      scope: 'session'
      owner: ConversationHeaderLineageOwnerProps
    }
    /** Optional Stash control in the resident composer tool row, supplied by the Stash plugin. */
    'conversation.input.stash': { kind: 'single'; scope: 'session-maybe'; owner: InputStashOwnerProps }
    /** Title-adjacent Session actions in ascending order; overflow is clipped and faded before the utilities, so overlays must portal. */
    'conversation.session.header.actions': {
      kind: 'list'
      scope: 'session'
      owner: ConversationHeaderActionOwnerProps
    }
    /** Right-aligned Session utilities in ascending order. */
    'conversation.session.header.utilities': {
      kind: 'list'
      scope: 'session'
      owner: ConversationHeaderActionOwnerProps
    }
    /** Global navigation before the Session title, available without a Session. */
    'conversation.header.leading': {
      kind: 'single'
      scope: 'root'
      owner: ConversationHeaderLeadingOwnerProps
    }
    /**
     * The header's far-right corner, past the utilities' edge and into the
     * header's own padding, for one control. The corner is laid out only while
     * its occupant renders something; an occupant with nothing to show renders
     * nothing, and the utilities take the header's edge.
     */
    'conversation.session.header.corner': {
      kind: 'single'
      scope: 'session'
      owner: ConversationHeaderCornerOwnerProps
    }
    /** Rows of the View tab row's More menu; the header shows More only while this list has registrations. */
    'conversation.session.header.views.actions': { kind: 'list'; scope: 'root'; owner: ConversationViewActionsOwnerProps }
    /**
     * Registered Conversation target Views, rendered one at a time. The active tab bar extends 1px into the
     * View's top edge at z-index 1; a View with positioned z-indexed content at that edge, such as a sticky
     * header, sets `isolation: isolate` on its root so the bar stays visible.
     */
    'conversation.view': { kind: 'list'; scope: 'session'; owner: ConvViewOwnerProps }
    /**
     * Selector-routed replacements for the current Session's resident composer; fixed overlays must
     * portal to the document body because the docked composer contains them.
     */
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerChainProps }
    /** Workspace picker shown by the blank-session Hero. */
    'conversation.hero.workspace': { kind: 'single'; scope: 'root'; owner: EmptyWorkspaceOwnerProps }
    /**
     * Wrap the Hero's target controls. A layer can reuse the native controls with a restricted Workspace list
     * or render its own draft target. Without a layer, the native controls render directly.
     */
    'conversation.hero.draftTarget': { kind: 'hoc'; scope: 'root'; owner: HeroDraftTargetOwnerProps }
    /**
     * Wrap the resident Hero composer. A layer can render its draft composer when `draftAvailable` is true
     * and pass through `children` otherwise. Without a layer, the resident composer renders directly.
     */
    'conversation.hero.draftComposer': { kind: 'hoc'; scope: 'root'; owner: HeroDraftComposerOwnerProps }
    /** Keep the native bar mounted through local editing and Session adoption. */
    'conversation.hero.openingBar': { kind: 'single'; scope: 'root'; owner: OpeningBarProps }
    /** Layers wrapping the Conversation scroll body; `hero` reports a blank, standalone home. */
    'conversation.hero.frame': { kind: 'hoc'; scope: 'root'; owner: HeroFrameOwnerProps }
    /** Brand mark shown before the blank-session headline. */
    'conversation.hero.brand.mark': { kind: 'single'; scope: 'root'; owner: HeroBrandMarkOwnerProps }
    /** Agent-preset control staged for a New Session. */
    'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe'; owner: HeroAgentPresetOwnerProps }
    /** Compact options right-aligned in the New Session row after the workspace and preset controls; rendered only with a Session. */
    'conversation.hero.options': { kind: 'list'; scope: 'session' }
    /** Optional Stash preview in the Hero opening composer; the owner renders it disabled. */
    'conversation.hero.stash': { kind: 'single'; scope: 'session-maybe'; owner: InputStashOwnerProps }
    /**
     * Full-width entries above the composer card; fixed overlays must portal to the document body
     * because the docked composer contains them.
     */
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: InputZone }
    /** Replace a queued message's preview and single-row glyph. The dock retains attachments and actions. */
    'conversation.input.queue.preview': {
      kind: 'chain'
      scope: 'session'
      inline: true
      owner: QueuePreviewOwnerProps
    }
    /** Non-interactive inline content after the count in the collapsed queue button. Excludes local echoes. */
    'conversation.input.queue.summary': {
      kind: 'chain'
      scope: 'session'
      inline: true
      owner: QueueSummaryOwnerProps
    }
    /** Replace the inline text editor only. Transfers to the resident composer bypass this slot. */
    'conversation.input.queue.editor': {
      kind: 'chain'
      scope: 'session'
      inline: true
      owner: QueueEditorOwnerProps
    }
    /**
     * Floating entries rendered inside the resident composer card; fixed overlays must portal to
     * the document body because the docked composer contains them.
     */
    'conversation.input.overlay': { kind: 'list'; scope: 'session'; owner: ComposerOverlayOwnerProps }
    /**
     * Ambient entries below the composer card; fixed overlays must portal to the document body
     * because the docked composer contains them.
     */
    'conversation.composer.dock': { kind: 'list'; scope: 'session'; owner: ComposerConnectionProps }
    /**
     * Compact controls at the left of the composer tool row; fixed overlays must portal to the
     * document body because the docked composer contains them.
     */
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    /**
     * Compact controls before the composer submit action; fixed overlays must portal to the
     * document body because the docked composer contains them.
     */
    'conversation.input.right': { kind: 'list'; scope: 'session'; owner: ComposerOccurrenceOwnerProps }
    /**
     * Compact action after the model selector; it can expand across the toolbar while retaining the
     * editor and submit action, and fixed overlays must portal to the document body because the
     * docked composer contains them.
     */
    'conversation.input.activity': { kind: 'single'; scope: 'session'; owner: InputActivityOwnerProps }
    /**
     * Resident composer body, including the no-Session inert state; fixed overlays must portal to
     * the document body because the docked composer contains them.
     */
    'conversation.composer.bar': { kind: 'single'; scope: 'session-maybe'; owner: ComposerBarOwnerProps }
    /**
     * Select by Session id to show noninteractive inline guidance in the built-in empty editor.
     * Its text names the textbox. When every selector declines, the editor shows its built-in prompt.
     */
    'conversation.input.placeholder': {
      kind: 'chain'
      scope: 'session'
      inline: true
      owner: InputPlaceholderOwnerProps
    }
    /**
     * Optional draft-attachment rail and drop target; fixed overlays must portal to the document
     * body because the docked composer contains them.
     */
    'conversation.input.attachments': {
      kind: 'single'
      scope: 'session-maybe'
      owner: ComposerAttachmentsOwnerProps
    }
    /**
     * Plan control inside the composer tool row; fixed overlays must portal to the document body
     * because the docked composer contains them.
     */
    'conversation.input.plan': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /**
     * Current-session permission control inside the composer tool row; fixed overlays must portal
     * to the document body because the docked composer contains them.
     */
    'conversation.input.permission': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /**
     * Model selector inside the composer tool row. When expanded controls cannot
     * share a line, the row sets --dsh-composer-model-text-display to none and
     * --dsh-composer-model-icon-display to block for an occupant's compact display.
     * Fixed overlays must portal to the document body because the docked composer contains them.
     */
    'conversation.input.model': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps & ComposerOccurrenceOwnerProps }
  }

  interface SlotFactoryMap {
    /** Reusable Conversation content instantiated by presentation hosts. */
    'conversation.content': {
      scope: 'session-maybe'
      props: ConversationContentInputProps
      children: {
        'conversation.session': { kind: 'single'; scope: 'session' }
        'conversation.composer': { kind: 'chain'; scope: 'session' }
        'conversation.composer.bar': { kind: 'single'; scope: 'session-maybe' }
        'conversation.input.dock': { kind: 'list'; scope: 'session' }
        'conversation.hero.stash': { kind: 'single'; scope: 'session-maybe' }
        'conversation.hero.frame': { kind: 'hoc'; scope: 'root' }
        'conversation.hero.brand.mark': { kind: 'single'; scope: 'root' }
        'conversation.hero.workspace': { kind: 'single'; scope: 'root' }
        'conversation.hero.draftTarget': { kind: 'hoc'; scope: 'root' }
        'conversation.hero.draftComposer': { kind: 'hoc'; scope: 'root' }
        'conversation.hero.openingBar': { kind: 'single'; scope: 'root' }
        'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe' }
        'conversation.hero.options': { kind: 'list'; scope: 'session' }
      }
      inject: ConversationInjected
      locale: 'conversation'
      slots: {
        views: { scope: 'session' }
        widthControls: { scope: 'root'; props: ConversationWidthControlsInputProps }
      }
    }
  }

  interface GlobalStandardProps {
    /** Workspace selector supplied by the independently loaded Workspace UI. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
  }

  interface SessionStandardProps {
    /** Selector hook over target-neutral Conversation assembly. */
    useConversation: UseConversation
    /** Selector hook over the Session input machine. */
    useInput: SnapshotSelectorHook<InputState>
    /** Stable public input actions for this Session. */
    inputActions: InputActions
  }

  interface SessionMaybeStandardProps {
    /** Selector hook whose values are absent without a current Session. */
    useConversation: MaybeSnapshotSelectorHook<ConversationSnapshot>
    /** Input values are absent without a current Session. */
    useInput: MaybeSnapshotSelectorHook<InputState>
    /** Input actions are absent without a current Session. */
    inputActions: InputActions | undefined
  }
}

/** Preset options controlled by a draft that has no Session binding. */
export interface HeroDraftPresetControl {
  readonly options: readonly { id: string; name?: string; description?: string }[]
  readonly selectedId?: string | undefined
  readonly disabled?: boolean | undefined
  /** Remote options are filtered by the selected Host. */
  readonly remote?: boolean | undefined
  readonly onSelect: (id: string) => void
}

/** Owner share of the Hero agent-preset control. */
export interface HeroAgentPresetOwnerProps {
  draftPreset?: HeroDraftPresetControl | undefined
  /** Optional display policy for the mode menu. A missing result hides the preset. */
  presetDisplay?: ((id: string, name: string) => string | undefined) | undefined
}

/** Header actions derive their state from standard Session props. */
export interface ConversationHeaderActionOwnerProps {
  /** Marker field: entries receive no owner-specific values. */
  children?: never
}

/** The header corner's occupant derives its state from standard Session props. */
export interface ConversationHeaderCornerOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never
}

/** The leading seat exposes global navigation independently of a Session. */
export interface ConversationHeaderLeadingOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never
}

/** Plain breadcrumb data handed to the optional lineage renderer. */
export interface ConversationHeaderLineageOwnerProps {
  /** Session represented by this breadcrumb title. */
  lineageSessionId: SessionId
  /** Display title available to a combined title/control renderer. */
  displayTitle: string
  /** Navigate to an ancestor title when present. */
  openTitle?: () => void
}

/** Point-in-time owner values for composer extension entries. */
export interface InputZone {
  readonly session: SessionSnapshot
  readonly input: InputState
}

/** Preview for one queued message accepted by the Host. */
export interface QueuePreviewOwnerProps {
  readonly message: UserMessage
  /** True when this is the only row, including local echoes in the count. */
  readonly single: boolean
}

/** Messages in display order for the collapsed queue button. */
export interface QueueSummaryOwnerProps {
  /** Host-accepted rows only, even when the count includes local echoes. */
  readonly messages: readonly UserMessage[]
}

/** Inline editing of one text-only queue row. The dock retains the save and cancel actions. */
export interface QueueEditorOwnerProps {
  readonly message: UserMessage
  /** Complete draft text, including any parts the editor hides. */
  readonly value: string
  /** Save raw text. Use body for blank checks and draft recovery, or raw when omitted. */
  readonly onEdit: (raw: string, body?: string) => void
  /** Render the dock's textarea with its save and cancel shortcuts for the editable text. */
  readonly renderEditor: (value: string, onEdit: (value: string) => void) => ReactNode
}

/** Conversation View entries obtain their data from registered standard hooks. */
export interface ConvViewOwnerProps {
  /** The embedded Sidebar and main view maintain independent reading positions. */
  readonly occurrence?: 'main' | 'embedded'
  /** Open a tool call's inspector when an inspection target is available. */
  inspectCall: ((callId: string) => void) | undefined
  /** Open one model request's inspector record when an inspection target is available. */
  inspectRequest: ((turn: number, step: number) => void) | undefined
  /** Focus request addressed to the selected View. */
  viewRequest: ConversationViewRequest | null
  /** Select a View and address one Session entity focus to it; ignored unless that View accepts the focus kind. */
  openView: (view: string, focus: ConversationFocus) => void
  /** Acknowledge the current one-shot focus request. */
  completeViewRequest: () => void
}

/** Base props of one target-owned Conversation View entry. */
export type ConvViewProps = PropsRuntime<'conversation.view'>

/**
 * Moves the draft of the Session a Hero shows to the Session that replaces it. The occurrence owner calls it at most
 * once per pick, synchronously with the step that shows the new Session, while it still retains both Sessions.
 */
export type WorkspaceSessionAdopter = (sessionId: SessionId) => void

/**
 * Handles a Workspace the Hero's picker chose: resolves that Workspace's blank Session, shows it in place of the
 * Session shown before, and calls `adopt` with it in the same step. A pick the owner no longer wants resolves
 * without calling `adopt`; a pick that failed rejects, and the owner reports the failure.
 */
export type WorkspaceSelectedHandler = (workspaceId: WorkspaceId, adopt: WorkspaceSessionAdopter) => Promise<void>

/** Business callbacks injected into the main Conversation shell. */
export interface ConversationShellInjected {
  /** Open the Workspace's blank Session as the main Session. */
  openWorkspace: WorkspaceSelectedHandler
}

/** Business callbacks injected into the shared Conversation content. */
export interface ConversationInjected {
  /**
   * Move this occurrence's draft text and attachments to another Session. Both Sessions must be retained; a draft
   * with a submission in flight stays where it is.
   */
  moveDraft: WorkspaceSessionAdopter
  /** Render the shared Lexical surface for a draft owned outside a Session. */
  renderDraftEditor: (props: SessionlessDraftEditorProps) => ReactNode
  /** Session-addressed composer block source, or the stable absent source. */
  hooks: {
    composerBlock: ObservableSnapshot<ComposerBlock | undefined>
    /** Effective shortcut catalog read by Hero hint controls. */
    shortcuts: ObservableSnapshot<readonly ShortcutCatalogEntry[]>
  }
  /** Register one mounted Conversation occurrence as a focus/scroll target. */
  registerConversationTarget?: (target: ConversationFocusTarget) => () => void
  /** Register the mounted main Hero's protected picker navigation. */
  registerHeroNavigation?: (surface: HeroNavigationSurface) => () => void
}

/** Business callbacks injected into the strict Session body. */
export interface ConversationSessionInjected {
  /** Package-owned View roster source bound only for the Conversation body. */
  readonly hooks: {
    readonly conversationViews: ObservableSnapshot<readonly ViewTab[]>
    readonly inspectCall: ObservableSnapshot<ConvViewOwnerProps['inspectCall']>
    readonly inspectRequest: ObservableSnapshot<ConvViewOwnerProps['inspectRequest']>
  }
  /** Bind input draft persistence to the Session-owned store instance. */
  bindDraftPersistence: (write: (draft: DraftSnapshot) => void) => () => void
  /** Select and activate one View while addressing one Session entity focus to it; ignored unless that View accepts the focus kind. */
  openView: (view: string, focus: ConversationFocus) => void
}

/** One customizable View tab listed in the More menu. */
export interface ConversationViewActionEntry {
  /** View id. */
  readonly id: string
  /** Resolved View label. */
  readonly label: string
  /** False while the View is manually unpinned. A pinned View still enters More when the header's width budget cannot hold it. */
  readonly pinned: boolean
  /** Whether this View is selected in this Session, independently of its pin state. */
  readonly active?: boolean
}

/** Owner share of the View tab row's More menu rows. */
export interface ConversationViewActionsOwnerProps {
  /** Views outside the header in registration order. */
  readonly entries: readonly ConversationViewActionEntry[]
  /**
   * Select a View in this Session without changing its pin state.
   * @param id - Listed View id.
   */
  readonly onOpen: (id: string) => void
  /**
   * Pin or unpin a View in every Session.
   * @param id - Listed View id.
   * @param pinned - Whether the View is manually pinned; the width budget can still fold it into More.
   */
  readonly onPinnedChange: (id: string, pinned: boolean) => void
  /** Close the More menu. */
  readonly onDismiss: () => void
}

/** Business callbacks injected into the strict Session header. */
export interface ConversationSessionHeaderInjected {
  /** Open the clicked title's actions. */
  /** Package-owned View roster source bound only for the Conversation header. */
  readonly hooks: {
    readonly conversationViews: ObservableSnapshot<readonly ViewTab[]>
    /** Ids of unpinned View tabs held in memory and shared by every Session until plugin reload. */
    readonly entryPins: ObservableSnapshot<readonly string[]>
    /** Whether `conversation.session.header.views.actions` has registrations. */
    readonly entryActions: ObservableSnapshot<boolean>
  }
  /**
   * Pin or unpin one View tab in every Session; Chat is ignored.
   * @param id - View id.
   * @param pinned - Whether the View is manually pinned; the width budget can still fold it into More.
   */
  setPinned: (id: string, pinned: boolean) => void
  /** Select a Session through the Session Controller. */
  open: (sessionId: SessionId) => void
  /** Select and activate one registered Conversation View. */
  selectView: (view: string) => void
}

/** Owner share of the resident composer bar. */
export interface ComposerBarOwnerProps {
  /** Local input for the main Hero until the Session authorizes its own draft. */
  openingDraft?: OpeningDraft
  /** Hero uses centered placement; composer uses the active bottom placement. */
  variant: 'hero' | 'composer'
  /** Conversation content occurrence rendering this composer; an unaddressed document paste reaches the main one. */
  occurrence: ConversationContentInputProps['variant']
  /** Optional owner check for automatic focus once the editor becomes editable. */
  consumeComposerFocus?: () => boolean
  /** A feature-owned block. Transient relay loss permits local edits only. */
  blocked?: ComposerBlock
  /** The selected Hero target is disconnected. */
  offline?: boolean
  /** Lock all message actions while preserving the resident composer surface. */
  disabled?: boolean
  /** Whether the shared Workspace picker is expanded. */
  workspacePickerOpen?: boolean
  /** Open the Workspace picker from the inert composer surface. */
  onRequestWorkspace?: () => void
  placeholder?: string
  /** Optional content rendered above the composer surface. */
  accessory?: ReactNode
}

/** One composer's entry in the document-level paste route. */
export interface ComposerFileIntakeTarget {
  /** Composer card containing every control of this composer. */
  readonly card: HTMLElement
  /** Conversation content occurrence rendering the composer. */
  readonly occurrence: ConversationContentInputProps['variant']
  /** Whether a routed paste may enter now; a refusing composer is skipped, and when no composer accepts the browser keeps the event. */
  readonly accepts: () => boolean
  /**
   * Add one routed paste through the composer's intake validation.
   * @param files - pasted browser files in clipboard order.
   * @param directories - members of `files` the clipboard entry API identified as directories.
   */
  readonly add: (files: readonly File[], directories?: ReadonlySet<File>) => void
}

/**
 * Join the document-level paste route shared by every composer of the plugin instance.
 * @param target - the registering composer.
 * @returns the disposer leaving the route; the last disposer removes the route's document listeners.
 */
export type ComposerFileIntake = (target: ComposerFileIntakeTarget) => () => void

/** Package-private operations injected into the resident composer bar. */
export interface ComposerBarInjected {
  /** Navigate to the exact local Session bound to an editor chip. */
  openReferencedSession?: (id: SessionId) => void
  /** Document paste routing across mounted composers. */
  registerFileIntake: ComposerFileIntake
  /** Transferred queued-message edit the resident composer carries, for a bound Session. */
  queueEditor?: import('./queue-edit.ts').QueueEditorActions
  keyboard: ComposerKeyboard | undefined
  /** Resolve the current authorization and draft only when the user requests Stash. */
  getStashActions?: () => import('../stash.ts').StashActions | undefined
  /** Revision of the optional Stash actions provider so editors re-read its current actions. */
  stashRevision?: ObservableSnapshot<number>
  /**
   * Register one picked batch; resolves to the rejection copy or null. Where
   * the browser shell reports host paths (the Desktop application), files
   * and folders with a real path become `@path` references in the draft
   * instead of uploads; `directories` names the members the drop source
   * identified as directories.
   */
  addFiles: ((files: readonly File[], directories?: ReadonlySet<File>) => string | null) | undefined
  removeAttachment: ((id: DraftAttachmentId) => void) | undefined
  resolveDraftAttachments: ((ids: readonly DraftAttachmentId[]) => readonly ComposerAttachment[]) | undefined
  /** Restart one failed file upload; absent without a session. */
  retryFileUpload: ((id: DraftAttachmentId) => void) | undefined
  toggleCommandMenu: ((selection: EditSelection, composerId: ComposerOccurrenceId) => void) | undefined
  stop: (() => void) | undefined
  /**
   * Submit empty input to retry the displayed failed generation.
   * @param failureSeq - sequence of the displayed failed turn/end.
   */
  retry: ((failureSeq: SessionSeq) => void) | undefined
  hooks: {
    /** Session-local queue editing state, empty without a binding. */
    queueEdit: ObservableSnapshot<import('./queue-edit.ts').QueueEditView>
    /** Whether ordinary prompts for this Session are being staged in page memory. */
    offlineStaging: ObservableSnapshot<boolean>
    /** Online Outbox request awaiting Host confirmation for this Session. */
    onlineOutboxSend: ObservableSnapshot<SessionRequestId | undefined>
    /** Readable sequence while the fixed Stop command is registered. */
    stopShortcut: ObservableSnapshot<readonly string[]>
    /**
     * Live busy-state submission preference: the delivery mode plain Enter
     * and the primary Send button use while the addressed agent is busy.
     */
    busyEnter: ObservableSnapshot<BusyEnterBehavior>
    /** Live per-draft upload states for drafts that upload when added. */
    fileUploads: ObservableSnapshot<DraftFileUploads>
    notices: ObservableSnapshot<InputNotice | null>
    lexicon: ObservableSnapshot<ReadonlyMap<'/' | '@', readonly string[]>>
    menuLauncher: ObservableSnapshot<InputTriggerLauncher | null>
  }
}

/** Identity passed by the mounted composer to its child slots. */
export interface ComposerOccurrenceOwnerProps {
  /** Absent when an independent renderer mounts the slot outside the composer. */
  readonly composerId?: ComposerOccurrenceId
}

/** Mounted composer identity and focus restoration for input overlays. */
export interface ComposerOverlayOwnerProps extends ComposerOccurrenceOwnerProps {
  /** Restore focus to this view’s editor. Absent for independently mounted overlays. */
  readonly focusComposer?: () => void
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  /** Display-only values contributed by composer controls for a retained Session. */
  interface ComposerReadingMap {
    context: number
    stash: boolean
  }
}

/** Owner share of the optional Stash controls in the resident composer and the Hero preview. */
export interface InputStashOwnerProps {
  /** Whether the composer currently has no draft text or attachments. */
  readonly empty: boolean
  /** Whether the composer connection is offline or temporarily blocked. */
  readonly offline: boolean
  /** Whether the Hero opening composer renders the disabled preview only. */
  readonly preview: boolean
  /** Target-scoped actions from the current Stash plugin provider, when available. */
  readonly actions?: StashActions | undefined
  /** Resolve the owning editor element on demand; returns null without a mounted editor. */
  readonly getEditor?: (() => HTMLDivElement | null) | undefined
}

/** Last confirmed composer values scoped to a Session and its authorization. */
export interface ComposerReadings {
  /** Read a previously confirmed display value for this authorized Session. */
  read<K extends keyof ComposerReadingMap>(key: K): ComposerReadingMap[K] | undefined
  /** Remember a display value without affecting command availability. */
  remember<K extends keyof ComposerReadingMap>(key: K, value: ComposerReadingMap[K]): void
}

/** The connection state and cached readings available to a composer control. */
export interface ComposerConnectionProps {
  readonly readings?: ComposerReadings | null
  /** Only display previously confirmed readings while the owning Host is unavailable. */
  readonly offline?: boolean
}

/** Owner share of the named plan, permission, and model controls. */
export interface InputControlOwnerProps extends ComposerConnectionProps {
  /** Whether the composer currently refuses interaction. */
  locked: boolean
}

/** A toolbar activity hides ordinary accessory controls while expanded; its occupant must release expansion on unmount. */
export interface InputActivityOwnerProps extends InputControlOwnerProps {
  /** @param active - whether the occupant needs the toolbar width before the submit action. */
  onActiveChange: (active: boolean) => void
}

/** Adding a key here changes the default render keys for plugins using ComposerBarProps. */
const baseComposerChildren = {
  'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' },
  'conversation.input.overlay': { kind: 'list', scope: 'session' },
  'conversation.input.permission': { kind: 'single', scope: 'session' },
  'conversation.input.left': { kind: 'list', scope: 'session' },
  'conversation.input.plan': { kind: 'single', scope: 'session' },
  'conversation.input.right': { kind: 'list', scope: 'session' },
  'conversation.input.model': { kind: 'single', scope: 'session' },
  'conversation.input.activity': { kind: 'single', scope: 'session' },
  'conversation.composer.dock': { kind: 'list', scope: 'session' },
} as const satisfies ChildrenDecl

/** Child slots owned by the built-in input bar. */
export const inputBarChildren = {
  ...baseComposerChildren,
  'conversation.input.placeholder': { kind: 'chain', scope: 'session', inline: true },
  'conversation.input.stash': { kind: 'single', scope: 'session-maybe' },
} as const satisfies ChildrenDecl

/** Composer bar props for a registration's child keys. The default preserves the original child slots. */
export type ComposerBarProps<K extends keyof ChildrenDecl = keyof typeof baseComposerChildren> =
  PropsRuntime<'conversation.composer.bar'>
  & PropsRenderSlots<K>
  & InjectFace<ComposerBarInjected>
  & PropsLocale<'conversation'>

/** Owner data for the built-in editor's placeholder selectors. */
export interface InputPlaceholderOwnerProps {
  /** Session displayed by this editor. */
  readonly sessionId: SessionId
}

/** Owner values used to elect a composer takeover. */
export interface ComposerChainProps {
  /** Current Session identity used by temporary business-owned entries. */
  sessionId: SessionId | undefined
  /** Current Session lifecycle state, absent without a selected Session. */
  session: SessionSnapshot | undefined
  /** Effective business-owned interaction awaiting the user in this Session. */
  pendingInteraction: SessionPendingInteraction | undefined
}

/** Conversation state exposed to scroll-body frame layers. */
export interface HeroFrameOwnerProps {
  /** Whether the body shows the blank home of a standalone, non-embedded Conversation. */
  hero: boolean
  /** Only the main home without a bound Session can host a pending draft. */
  draftAvailable?: boolean
}

/** Brand-mark presentation selected by the blank home. */
export interface HeroBrandMarkOwnerProps {
  /** Requested square edge in pixels. */
  size: number
}

/** Full props of the resident optional-Session Conversation shell. */
export type ConversationSlotProps =
  PropsRuntime<'main.conversation'>
  & PropsRenderSlots<'conversation.header'>
  & PropsRenderFactories

/** Inputs shared by main and embedded Conversation content occurrences. */
export interface ConversationContentInputProps {
  variant: 'main' | 'embedded'
  phase: 'settling' | 'hero' | 'active'
  hero: boolean
  /** An embedded owner can limit automatic focus to explicit opens, including a delayed unlock. */
  consumeComposerFocus?: () => boolean
  /** What a Workspace picked in the Hero does in this occurrence; the main occurrence opens it as the main Session. */
  onWorkspaceSelected: WorkspaceSelectedHandler
  /** Text the blank-session Hero shows instead of its default headline and preview badge. */
  headline?: string | undefined
}

/** Values passed from shared content to its occurrence-selected width controls. */
export interface ConversationWidthControlsInputProps {
  /** Mounted Conversation body measured and styled by the selected controls. */
  container: HTMLDivElement | null
  /** Current body phase; handles render only for an active transcript. */
  phase: ConversationContentInputProps['phase']
}

/** Full props of the reusable Conversation Factory definition. */
export type ConversationContentProps = FactoryComponentPropsOf<'conversation.content'>

/** Shared target-neutral Conversation store handle. */
export type ConversationStore = ReturnType<typeof createConversationStore>

/** Full props of the Factory's caller-selectable Conversation View position. */
export type ConversationViewsProps = FactoryLocalComponentPropsOf<'conversation.content', 'views'>

/** Full props of the Factory's caller-selected width-control position. */
export type ConversationWidthControlsProps =
  FactoryLocalComponentPropsOf<'conversation.content', 'widthControls'>

/** Full props of the strict Session body. */
export type ConversationSessionSlotProps =
  PropsRuntime<'conversation.session'>
  & PropsRenderSlots<'conversation.view'>
  & PropsStore<ConversationStore>
  & InjectFace<ConversationSessionInjected>

/** Full props of the resident navigation header. */
export type ConversationHeaderProps =
  PropsRuntime<'conversation.header'>
  & PropsRenderSlots<'conversation.header.leading' | 'conversation.session.header'>

/** Full props of the strict Session header. */
export type ConversationSessionHeaderSlotProps =
  PropsRuntime<'conversation.session.header'>
  & PropsRenderFactories
  & PropsRenderSlots<
    'conversation.session.header.lineage'
    | 'conversation.session.header.actions'
    | 'conversation.session.header.utilities'
    | 'conversation.session.header.corner'
    | 'conversation.session.header.views.actions'
  >
  & PropsStore<ConversationStore>
  & InjectFace<ConversationSessionHeaderInjected>
  & PropsLocale<'conversation'>

/** Full props of the draft-attachment renderer. */
export type ComposerAttachmentsProps =
  PropsRuntime<'conversation.input.attachments'> & PropsLocale<'conversation'>

/** Command menu controls shared by the main and sessionless composers. */
export interface ComposerCommandTriggerProps {
  label: string
  open: boolean
  disabled: boolean
  onToggle: () => void
  controls?: string | undefined
  onPress?: (() => void) | undefined
}

/** Workspace-owned input and controls before a blank Session is available. */
interface OpeningDraft {
  readonly input: { text: string; selection: [number, number]; sendRequested?: boolean }
  readonly label: string
  readonly placeholder: string
  readonly onFocus: () => void
  readonly onEdit: () => void
  readonly onComposition: (active: boolean) => void
  readonly onFiles: (files: File[]) => void
  readonly onKey: (event: import('react').KeyboardEvent<HTMLElement>) => void
  readonly files: readonly File[]
  readonly removeFile: (index: number) => void
  readonly renderStatus: () => ReactNode
  readonly renderControls: (focus: () => void) => ReactNode
}

/** Let Workspace navigation supply draft actions without replacing the native composer. */
export interface OpeningBarProps {
  readonly draftAvailable: boolean
  readonly renderOpeningBar: (draft?: OpeningDraft) => ReactNode
  readonly pendingLayout?: HeroDraftComposerOwnerProps['pendingLayout']
}

/** Native controls available to a plugin that supplies its own draft before Session creation. */
export interface HeroDraftComposerOwnerProps {
  readonly draftAvailable: boolean
  /** Resident composer styles and labels for the local editor before Session binding. */
  readonly pendingLayout?: {
    bar: string
    card: string | undefined
    editor: string | undefined
    controls: string | undefined
    attach: string | undefined
    send: string | undefined
    placeholder: string
    addImages: string
    tools?: string | undefined
    trailing?: string | undefined
    status?: string | undefined
    indicator?: string | undefined
    sendIcon?: ReactNode
    renderStash?: (empty: boolean) => ReactNode
  }
  readonly renderDraftEditor?: ConversationInjected['renderDraftEditor']
  readonly renderCommandTrigger?: (props: ComposerCommandTriggerProps) => ReactNode
}

/** Native workspace control available to a sessionless hero draft. */
export interface HeroDraftTargetOwnerProps {
  readonly draftAvailable: boolean
  readonly targetSessionId?: SessionId | undefined
  /** Request the active Host's own directory only while its Workspace menu is open. */
  readonly workspaceMenuOpen?: boolean
  /** Render a Host-scoped Workspace menu and keep the native Agent preset control. */
  readonly renderHostTarget?: (options: {
    preview?: { workspace: WorkspaceId; title: string }
    /** Lock the picker only while the Host itself cannot serve this target. */
    hostUnavailable?: boolean
    directory: NonNullable<EmptyWorkspaceOwnerProps['hostDirectory']>
    allowAddWorkspace: boolean
    onAddWorkspace?: (() => void) | undefined
    onPick?: (id: WorkspaceId) => void
  }) => ReactNode
  readonly renderDraftPreset?: ((control: HeroDraftPresetControl, fallback: ReactNode) => ReactNode) | undefined
  /** Render the native target controls with optional preset labels and a restricted Workspace list. */
  readonly renderNativeTarget?: ((
    display: NonNullable<HeroAgentPresetOwnerProps['presetDisplay']>,
    filterWorkspace?: (id: WorkspaceId) => boolean,
  ) => ReactNode) | undefined
  /** Whether the native Workspace menu can delegate its Add Workspace action. */
  readonly supportsWorkspaceAddAction?: true
  readonly renderWorkspace: (options: {
    label?: string | undefined
    selectedId?: WorkspaceId | undefined
    filterWorkspace: (id: WorkspaceId) => boolean
    workspaceTitle?: ((id: WorkspaceId, title: string) => string) | undefined
    allowAddWorkspace: boolean
    onAddWorkspace?: (() => void) | undefined
    buttonRef?: RefObject<HTMLButtonElement | null> | undefined
    onPick: (id: WorkspaceId) => void
  }) => ReactNode
}

/** Owner share common to blank-session Workspace pickers. */
export interface EmptyWorkspaceOwnerProps {
  open: boolean
  anchorRef?: RefObject<HTMLElement | null>
  /** Replace the merged Workspace list with the selected Host's authoritative rows or load state. */
  hostDirectory?: WorkspaceSnapshot['items'] | 'loading' | 'unavailable' | undefined
  /** Currently selected Workspace, when available. */
  selectedId?: WorkspaceId | undefined
  /** Optional restriction applied to the native list. */
  filterWorkspace?: ((id: WorkspaceId) => boolean) | undefined
  /** Display-only title override for the filtered list. */
  workspaceTitle?: ((id: WorkspaceId, title: string) => string) | undefined
  /** Whether the native local directory picker is available for this target. */
  allowAddWorkspace?: boolean | undefined
  onAddWorkspace?: (() => void) | undefined
  onPick: (workspaceId: WorkspaceId) => void
  onClose: () => void
}
