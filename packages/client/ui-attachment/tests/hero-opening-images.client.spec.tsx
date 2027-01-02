// @vitest-environment jsdom
/** Main Hero opening draft (PendingFiles) and bound draft image keyboard wiring through the real composer. */
import type { ReactNode } from 'react'
import { useMemo, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  SlotTestRuntime, stubConfigForm, syncedConfig, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyConversation, inject as injectConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ComposerBarInjected, ComposerBarOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import * as attachmentPlugin from '../src/client/index.ts'
import {
  hold, jump, makePolicy, previewDialog, previewSrc, release, type ImageNavigationPolicy,
} from './image-navigation.fixture.ts'

// jsdom implements no Range geometry; Lexical measures the caret once the Hero editor is editable.
Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})

usePinnedBrowserLanguages('zh-CN')

type OpeningDraft = NonNullable<ComposerBarOwnerProps['openingDraft']>
type MainRootProps = PropsRenderSlots<'main'>

const LAYOUT_CHILDREN = { main: { kind: 'keyed', scope: 'root' } } as const
const IMAGE_REF: ImageAttachmentRef = {
  attachmentId: AttachmentId('image-stored-1'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
}

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function AppRoot({ renderSlot }: MainRootProps) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

function imageFile(name: string): File {
  return new File([Uint8Array.of(1, 2, 3)], name, { type: 'image/png' })
}

function pdfFile(name: string): File {
  return new File([Uint8Array.of(1, 2)], name, { type: 'application/pdf' })
}

interface OpeningState {
  readonly files: readonly File[]
  readonly input: OpeningDraft['input']
  readonly revision: number
}

/** Pending-navigation draft state: files, a mutable HeroInput object, and rerender publication. */
function createOpeningStore(initialFiles: readonly File[]) {
  let state: OpeningState = {
    files: initialFiles,
    input: { text: 'abcd', selection: [1, 3] },
    revision: 0,
  }
  const listeners = new Set<() => void>()
  const publish = (next: Partial<OpeningState>): void => {
    state = { ...state, ...next, revision: state.revision + 1 }
    for (const listener of [...listeners]) listener()
  }
  return {
    get: (): OpeningState => state,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setFiles: (files: readonly File[]): void => { publish({ files }) },
    setSendRequested: (sendRequested: boolean): void => {
      state.input.sendRequested = sendRequested
      publish({})
    },
    switchInput: (): void => { publish({ input: { text: 'other', selection: [0, 0] } }) },
  }
}

function previewCloseButton(): HTMLButtonElement {
  const button = previewDialog()?.querySelector<HTMLButtonElement>('button')
  if (button === null || button === undefined) throw new Error('preview close control is missing')
  return button
}

function attachmentSrc(name: string): string {
  const button = screen.getByRole('button', { name })
  const src = button.querySelector('img')?.getAttribute('src')
  if (src === null || src === undefined) throw new Error(`attachment "${name}" has no image source`)
  return src
}

function editorInput(): HTMLElement {
  const editor = document.querySelector<HTMLElement>('[data-composer-input]')
  if (editor === null) throw new Error('composer editor is missing')
  return editor
}

function editorTextNode(editor: HTMLElement): Text {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE && (node.nodeValue ?? '').includes('abcd')) return node as Text
  }
  throw new Error('opening editor has no draft text node')
}

interface Bench {
  readonly runtime: SlotTestRuntime
  readonly view: ReturnType<SlotTestRuntime['renderRoot']>
  readonly revoked: ReturnType<typeof vi.spyOn>
  readonly opening: ReturnType<typeof createOpeningStore>
  readonly registerPolicy: (policy: ImageNavigationPolicy) => () => void
  readonly bindSession: () => Promise<ReturnType<SlotTestRuntime['sessions']['retain']>>
  readonly unbindSession: (reference: ReturnType<SlotTestRuntime['sessions']['retain']>) => Promise<void>
  readonly addBoundImages: (files: readonly File[]) => Promise<void>
}

async function bench(initialFiles: readonly File[] = [
  imageFile('a.png'), imageFile('b.png'), imageFile('c.png'), pdfFile('note.pdf'),
]): Promise<Bench> {
  let urlSeq = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++urlSeq}`)
  const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  runtime.fileUpload.uploadImage = (sessionId, ...args) => {
    const session = runtime.sessions.behavior(sessionId) as { uploadImage?: (...input: unknown[]) => Promise<unknown> }
    if (session.uploadImage === undefined) throw new Error('test image upload has no Session override')
    return session.uploadImage(...args)
  }
  const uploadImage = vi.fn(async () => ({
    ok: true,
    value: { receiptId: 'image-receipt', image: IMAGE_REF },
  }))
  const boundId = await runtime.sessions.add({
    id: 'session-bound',
    summary: { title: 'S', displayTitle: 'S', cwd: '/proj', blank: true, running: false, updatedAt: 1 },
    snapshot: { blank: true },
    session: {
      loadOlder: vi.fn(),
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      cancel: vi.fn(),
      uploadImage,
    },
  })
  await runtime.workspaces.update((draft) => {
    draft.items = [{ workspaceId: 'workspace-hero', title: 'Proj', path: '/proj', sessionIds: [boundId] } as never]
  })
  runtime.ctx.provide('uiWorkspace', { openWorkspace: vi.fn(async () => {}), openSession: vi.fn() } as never)
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: { getSnapshot: () => true, subscribe: () => () => {} } },
    get: () => stubConfigForm().scope,
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  locale.setLocale('en')
  runtime.ctx.provide('shortcuts', {
    catalog: { getSnapshot: () => [], subscribe: () => () => {} },
    register: () => () => {},
    registerFixed: () => () => {},
    observeFixedInput: () => () => {},
    describeBinding: () => ({ binding: null, keys: [], issue: null, conflicts: [] }),
  } as never)
  runtime.ctx.provide('fileDrag', {
    actions: { prepare: vi.fn(async () => ({ start: () => true, release: () => {} })), reportFailure: vi.fn() },
    read: () => undefined,
  } as never)
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
  await runtime.mount({ inject: [...injectConversation], apply: applyConversation }, syncedConfig({
    busyEnter: 'queue', maxConcurrentFileUploads: 2,
  }))
  await runtime.mount(attachmentPlugin)

  const opening = createOpeningStore(initialFiles)
  function OpeningBar({ draftAvailable, renderOpeningBar }: {
    readonly draftAvailable: boolean
    readonly renderOpeningBar: (draft?: OpeningDraft) => ReactNode
  }) {
    const state = useSyncExternalStore(opening.subscribe, opening.get)
    const draft = useMemo<OpeningDraft>(() => ({
      input: state.input,
      label: 'Message',
      placeholder: 'Message',
      onFocus: () => {},
      onEdit: () => {},
      onComposition: () => {},
      onFiles: () => {},
      onKey: () => {},
      files: state.files,
      removeFile: (index) => { opening.setFiles(state.files.filter((_, current) => current !== index)) },
      renderStatus: () => null,
      renderControls: () => null,
    }), [state])
    return <>{draftAvailable ? renderOpeningBar(draft) : renderOpeningBar()}</>
  }
  runtime.slots.inject('conversation.hero.openingBar', () =>
    runtime.slots.register({ name: 'conversation.hero.openingBar' } as never, OpeningBar as never))

  const registerPolicy = (policy: ImageNavigationPolicy): (() => void) => {
    const service = runtime.ctx.get('imageNavigation')
    if (service === undefined) throw new Error('ctx.imageNavigation is unavailable')
    let dispose!: () => void
    act(() => { dispose = service.register(policy) })
    return dispose
  }
  const composer = (): ComposerBarInjected => {
    const entry = runtime.slots.entries('conversation.composer.bar')[0]
    if (entry?.inject === undefined) throw new Error('conversation.composer.bar inject is unavailable')
    return (entry.inject as (id: typeof boundId) => ComposerBarInjected & Record<string, unknown>)(boundId)
  }
  const bindSession = async (): Promise<ReturnType<SlotTestRuntime['sessions']['retain']>> => {
    let reference!: ReturnType<SlotTestRuntime['sessions']['retain']>
    await act(async () => {
      reference = runtime.sessions.retain(boundId, { source: 'mainView', facets: { conversation: true } })
      await reference.ready
    })
    await runtime.flush()
    return reference
  }
  const unbindSession = async (reference: ReturnType<SlotTestRuntime['sessions']['retain']>): Promise<void> => {
    await act(async () => { reference.release() })
    await runtime.flush()
  }
  const addBoundImages = async (files: readonly File[]): Promise<void> => {
    let error: string | null | undefined
    await act(async () => { error = composer().addFiles?.(files) })
    if (error !== null && error !== undefined) throw new Error(`addFiles refused: ${error}`)
    await runtime.flush()
  }
  const view = runtime.renderRoot()
  return {
    runtime, view, revoked, opening, registerPolicy, bindSession, unbindSession, addBoundImages,
  }
}

const fonts = Object.getOwnPropertyDescriptor(document, 'fonts')

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  Object.defineProperty(document, 'fonts', { configurable: true, value: new EventTarget() })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (fonts === undefined) Reflect.deleteProperty(document, 'fonts')
  else Object.defineProperty(document, 'fonts', fonts)
  localStorage.clear()
  sessionStorage.clear()
})

describe('main Hero opening draft image shortcuts', () => {
  it('shows Command-held image hints on the opening draft rail', async () => {
    const b = await bench()
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    expect(b.view.container.querySelector('[data-pending-hero]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'a.png' })).toBeTruthy()
    vi.useFakeTimers()

    hold('meta')
    act(() => { vi.advanceTimersByTime(149) })
    expect(screen.queryByText('⌘1')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByText('⌘1')).toBeTruthy()
    expect(screen.getByText('⌘2')).toBeTruthy()
    expect(screen.getByText('⌘3')).toBeTruthy()
    expect(screen.queryByText('⌘4')).toBeNull()
    release('meta')
    expect(screen.queryByText('⌘1')).toBeNull()
  })

  it('opens the opening draft image preview with Command+digit and restores composer focus and selection', async () => {
    const b = await bench()
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const secondSrc = attachmentSrc('b.png')
    const editor = editorInput()
    editor.focus()
    const textNode = editorTextNode(editor)
    window.getSelection()?.setBaseAndExtent(textNode, 1, textNode, 3)

    expect(jump('Digit2', 'meta')).toBe(false)
    expect(previewDialog()).toBeTruthy()
    expect(previewSrc()).toBe(secondSrc)
    expect(document.activeElement).not.toBe(editor)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement).toBe(editor)
    const selection = window.getSelection()
    expect(selection?.anchorNode).toBe(textNode)
    expect(selection?.anchorOffset).toBe(1)
    expect(selection?.focusNode).toBe(textNode)
    expect(selection?.focusOffset).toBe(3)
  })

  it('keeps the bound blank-Hero branch working as the opening comparison', async () => {
    const b = await bench([])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const reference = await b.bindSession()
    await b.addBoundImages([imageFile('x.png'), imageFile('y.png')])
    expect(b.view.container.querySelector('[data-pending-hero]')).toBeNull()
    const secondSrc = attachmentSrc('y.png')
    const editor = editorInput()
    editor.focus()
    vi.useFakeTimers()

    hold('meta')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('⌘1')).toBeTruthy()
    expect(screen.getByText('⌘2')).toBeTruthy()
    release('meta')
    vi.useRealTimers()

    expect(jump('Digit2', 'meta')).toBe(false)
    expect(previewSrc()).toBe(secondSrc)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement).toBe(editor)
    await b.unbindSession(reference)
  })

  it('alternates between opening and bound draft rails and releases opening image URLs on bind', async () => {
    const b = await bench([imageFile('a.png'), imageFile('b.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const openingFirstSrc = attachmentSrc('a.png')
    const openingSecondSrc = attachmentSrc('b.png')

    expect(jump('Digit1', 'meta')).toBe(false)
    expect(previewSrc()).toBe(openingFirstSrc)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()

    const reference = await b.bindSession()
    expect(b.revoked).toHaveBeenCalledWith(openingFirstSrc)
    expect(b.revoked).toHaveBeenCalledWith(openingSecondSrc)
    await b.addBoundImages([imageFile('x.png'), imageFile('y.png')])
    const boundSecondSrc = attachmentSrc('y.png')
    editorInput().focus()
    expect(jump('Digit2', 'meta')).toBe(false)
    expect(previewSrc()).toBe(boundSecondSrc)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    await b.unbindSession(reference)

    expect(b.view.container.querySelector('[data-pending-hero]')).not.toBeNull()
    const restoredSecondSrc = attachmentSrc('b.png')
    expect(restoredSecondSrc).not.toBe(openingSecondSrc)
    editorInput().focus()
    expect(jump('Digit2', 'meta')).toBe(false)
    expect(previewSrc()).toBe(restoredSecondSrc)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
  })

  it('closes an opening preview, revokes its URL, and restores focus when the image disappears', async () => {
    const b = await bench([imageFile('a.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const onlySrc = attachmentSrc('a.png')
    const editor = editorInput()
    editor.focus()

    expect(jump('Digit1', 'meta')).toBe(false)
    expect(previewSrc()).toBe(onlySrc)
    act(() => { b.opening.setFiles([]) })
    expect(previewDialog()).toBeUndefined()
    expect(b.revoked).toHaveBeenCalledWith(onlySrc)
    expect(document.activeElement).toBe(editor)
    expect(screen.queryByRole('button', { name: 'a.png' })).toBeNull()
  })

  it('closes the opening preview through its close control and restores composer focus', async () => {
    const b = await bench([imageFile('a.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const editor = editorInput()
    editor.focus()

    expect(jump('Digit1', 'meta')).toBe(false)
    fireEvent.click(previewCloseButton())
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement).toBe(editor)
  })

  it('withholds opening shortcuts and keeps the editor non-editable while sendRequested is set', async () => {
    vi.useFakeTimers()
    const b = await bench()
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    act(() => { b.opening.setSendRequested(true) })
    expect(editorInput().getAttribute('contenteditable')).not.toBe('true')

    hold('meta')
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('⌘1')).toBeNull()
    release('meta')
    expect(jump('Digit2', 'meta')).toBe(true)
    expect(previewDialog()).toBeUndefined()
  })

  it('does not steal focus when sendRequested changes while an opening preview is open', async () => {
    const b = await bench([imageFile('a.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const editor = editorInput()
    editor.focus()
    expect(jump('Digit1', 'meta')).toBe(false)
    expect(previewDialog()).toBeTruthy()

    act(() => { b.opening.setSendRequested(true) })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement).not.toBe(editor)
    expect(document.activeElement?.hasAttribute('data-composer-input')).toBe(false)
  })

  it('does not steal focus when the opening draft input changes while a preview is open', async () => {
    const b = await bench([imageFile('a.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    editorInput().focus()
    expect(jump('Digit1', 'meta')).toBe(false)
    expect(previewDialog()).toBeTruthy()

    act(() => { b.opening.switchInput() })
    const close = previewCloseButton()
    close.focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement?.hasAttribute('data-composer-input')).toBe(false)
  })

  it('does not steal focus when the opening draft binds while a preview is open', async () => {
    const b = await bench([imageFile('a.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    editorInput().focus()
    expect(jump('Digit1', 'meta')).toBe(false)
    expect(previewDialog()).toBeTruthy()
    const outside = document.createElement('input')
    document.body.append(outside)
    outside.focus()

    await b.bindSession()
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('does not restore focus after the composer unmounts with an opening preview open', async () => {
    const b = await bench([imageFile('a.png')])
    b.registerPolicy(makePolicy({ modifier: 'meta' }))
    const editor = editorInput()
    editor.focus()
    expect(jump('Digit1', 'meta')).toBe(false)
    expect(previewDialog()).toBeTruthy()

    act(() => { b.view.unmount() })
    expect(previewDialog()).toBeUndefined()
    expect(document.activeElement).not.toBe(editor)
  })
})
