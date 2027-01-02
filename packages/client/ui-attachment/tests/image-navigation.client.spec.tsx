// @vitest-environment jsdom
/** Hero image keyboard policy integration on the attachment rail and original-image preview. */
import type { ComposerAttachment, ComposerAttachmentsOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { FeatureHandle, SlotView } from '@deepseek-ai/dsh-client-test-runtime'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en, zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as attachmentPlugin from '../src/client/index.ts'
import {
  hold, jump, makePolicy, previewDialog, previewSrc, release,
  type ImageNavigationPolicy,
} from './image-navigation.fixture.ts'

interface ImageNavigation {
  register(policy: ImageNavigationPolicy): () => void
}

const fileDrag = {
  prepare: vi.fn(async () => ({ start: () => true, release: () => {} })),
  reportFailure: vi.fn(),
}

function attachment(id: string, name = `${id}.png`): ComposerAttachment {
  return {
    kind: 'image',
    id: id as ComposerAttachment['id'],
    file: new File([Uint8Array.of(1)], name, { type: 'image/png' }),
    previewUrl: `blob:${id}`,
  }
}

function fileDraft(id: string, name = `${id}.pdf`): ComposerAttachment {
  return {
    kind: 'file',
    id: id as ComposerAttachment['id'],
    file: new File([Uint8Array.of(1, 2)], name, { type: 'application/pdf' }),
  }
}

function owner(overrides: Partial<ComposerAttachmentsOwnerProps> = {}): ComposerAttachmentsOwnerProps {
  return {
    attachments: [],
    canAcceptDrop: true,
    onAddFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    uploads: {},
    onRetryFile: vi.fn(),
    uploadFailureText: (reason: string) => `refused:${reason}`,
    ...overrides,
  }
}

interface Bench {
  readonly runtime: SlotTestRuntime
  readonly feature: FeatureHandle
  readonly slot: SlotView<'conversation.input.attachments'>
  update(changes: Partial<ComposerAttachmentsOwnerProps>): void
  replace(next: ComposerAttachmentsOwnerProps): void
  navigation(): ImageNavigation
  register(policy: ImageNavigationPolicy): () => void
}

async function bench(initial: ComposerAttachmentsOwnerProps = owner(), initialPolicy?: ImageNavigationPolicy): Promise<Bench> {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const locale = new LocaleRuntime(runtime.ctx)
  locale.register('conversation', { en, zh })
  locale.setLocale('zh')
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('fileDrag', { actions: fileDrag, read: () => undefined })
  runtime.ctx.provide('contextMenus', { open: vi.fn() } as never)
  await runtime.declare({ 'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' } })
  const feature = await runtime.mount(attachmentPlugin)
  const navigation = (): ImageNavigation => {
    const service = runtime.ctx.get('imageNavigation')
    if (service === undefined) throw new Error('ctx.imageNavigation is unavailable')
    return service
  }
  const register = (policy: ImageNavigationPolicy): () => void => {
    let dispose!: () => void
    act(() => { dispose = navigation().register(policy) })
    return dispose
  }
  if (initialPolicy !== undefined) register(initialPolicy)
  let current = initial
  const slot = runtime.renderSlot('conversation.input.attachments', current)
  return {
    runtime,
    feature,
    slot,
    update: (changes) => { current = { ...current, ...changes }; slot.update(current) },
    replace: (next) => { current = next; slot.update(current) },
    navigation,
    register,
  }
}

function trackedPolicy(options: Parameters<typeof makePolicy>[0] = {}) {
  const base = makePolicy(options)
  const keys = vi.fn((index: number) => base.keys(index))
  const isHint = vi.fn((event: KeyboardEvent) => base.isHint(event))
  const index = vi.fn((event: KeyboardEvent, count: number) => base.index(event, count))
  return {
    policy: { hintDelayMs: base.hintDelayMs, keys, isHint, index } satisfies ImageNavigationPolicy,
    keys,
    isHint,
    index,
  }
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.platform
})

describe('image keyboard policy', () => {
  it('applies a policy registered before the attachment rail mounts', async () => {
    vi.useFakeTimers()
    const spy = trackedPolicy({ modifier: 'alt' })
    const b = await bench(owner({
      attachments: [attachment('a'), attachment('b')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }), spy.policy)
    expect(jump('Digit2', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    fireEvent.keyDown(window, { key: 'Escape' })
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt2')).toBeTruthy()
    release('alt')
    expect(b.navigation()).toBeDefined()
  })

  it('numbers only images, delays badges, and switches previews through policy indices', async () => {
    vi.useFakeTimers()
    document.documentElement.dataset.platform = 'darwin'
    const restore = vi.fn()
    const rememberHeroComposer = vi.fn(() => restore)
    const attachments = [attachment('a'), fileDraft('f'), attachment('b'), attachment('c')]
    const b = await bench(owner({ attachments, rememberHeroComposer }))
    const spy = trackedPolicy({ modifier: 'alt' })
    b.register(spy.policy)

    const second = screen.getByRole('button', { name: 'b.png' })
    fireEvent.pointerEnter(second)
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByRole('tooltip', { hidden: true }).getAttribute('aria-label')).toBe('查看原图 Alt 2')
    expect(spy.keys).toHaveBeenCalledWith(1)
    fireEvent.pointerLeave(second)

    hold('alt')
    act(() => { vi.advanceTimersByTime(149) })
    expect(screen.queryByText('Alt1')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByText('Alt3')).toBeTruthy()
    expect(screen.queryByText('Alt4')).toBeNull()
    fireEvent.keyUp(window, { key: 'Alt' })
    expect(screen.queryByText('Alt3')).toBeNull()

    hold('alt')
    act(() => { vi.advanceTimersByTime(10) })
    fireEvent.blur(window)
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    fireEvent.keyDown(window, { key: 'Alt', altKey: true, repeat: true })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()

    expect(jump('Digit4', 'alt')).toBe(true)
    expect(spy.index.mock.lastCall?.[1]).toBe(3)
    expect(jump('Digit2', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    expect(screen.getByText('2 / 3')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '下一张图片' }))
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭原图预览' }))
    expect(jump('Digit4', 'alt')).toBe(true)
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:a')
    expect(fireEvent.keyDown(window, { key: 'ArrowLeft' })).toBe(false)
    expect(previewSrc()).toBe('blob:c')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(previewSrc()).toBe('blob:a')
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    expect(previewSrc()).toBe('blob:b')
    fireEvent.click(screen.getByRole('button', { name: '上一张图片' }))
    expect(previewSrc()).toBe('blob:a')
    expect(restore).not.toHaveBeenCalled()

    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit2', 'alt')).toBe(false)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(restore).toHaveBeenCalledOnce()
    expect(rememberHeroComposer).toHaveBeenCalledOnce()

    b.update({ attachments: attachments.slice(1) })
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    expect(spy.index.mock.lastCall?.[1]).toBe(2)
    fireEvent.keyDown(window, { key: 'Escape' })
  })

  it('cancels pending hints and withdraws listeners when the policy changes or is removed', async () => {
    vi.useFakeTimers()
    const b = await bench(owner({
      attachments: [attachment('a'), attachment('b')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    const first = trackedPolicy({ modifier: 'alt' })
    const disposeFirst = b.register(first.policy)
    hold('alt')
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.queryByText('Alt1')).toBeNull()
    act(() => { disposeFirst(); disposeFirst() })
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('Alt1')).toBeNull()
    first.index.mockClear()
    expect(jump('Digit1', 'alt')).toBe(true)
    expect(first.index).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()

    const reRegistered = b.register(trackedPolicy({ modifier: 'alt' }).policy)
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    act(() => { reRegistered() })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')

    const second = trackedPolicy({
      modifier: 'meta',
      hintDelayMs: 50,
      keys: index => index < 9 ? ['M', String(index + 1)] : undefined,
    })
    const disposeSecond = b.register(second.policy)
    hold('meta')
    act(() => { vi.advanceTimersByTime(49) })
    expect(screen.queryByText('M1')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByText('M1')).toBeTruthy()
    expect(screen.getByText('M2')).toBeTruthy()
    release('meta')
    expect(jump('Digit2', 'meta')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    fireEvent.keyDown(window, { key: 'Escape' })

    hold('meta')
    act(() => { vi.advanceTimersByTime(50) })
    expect(screen.getByText('M1')).toBeTruthy()
    act(() => { disposeSecond(); disposeSecond() })
    expect(screen.queryByText('M1')).toBeNull()
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.queryByText('M1')).toBeNull()
    release('meta')

    const third = b.register(trackedPolicy({ modifier: 'alt' }).policy)
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:a')
    fireEvent.keyDown(window, { key: 'Escape' })
    act(() => { third() })
  })

  it('cancels pending and visible hints when another key is pressed while the hint key is held', async () => {
    vi.useFakeTimers()
    const b = await bench(owner({
      attachments: [attachment('a'), attachment('b')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    const spy = trackedPolicy({ modifier: 'alt' })
    b.register(spy.policy)

    hold('alt')
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.queryByText('Alt1')).toBeNull()
    expect(fireEvent.keyDown(window, { key: 'a', code: 'KeyA', altKey: true })).toBe(true)
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.queryByText('Alt1')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    release('alt')

    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    expect(fireEvent.keyDown(window, { key: 'b', code: 'KeyB', altKey: true })).toBe(true)
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
  })

  it('guards out-of-range indices and consumes only accepted events', async () => {
    const b = await bench(owner({
      attachments: [attachment('a'), attachment('b'), attachment('c')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    let result: number | undefined = 5
    const spy = trackedPolicy({ modifier: 'alt', index: () => result })
    b.register(spy.policy)
    const downstream = vi.fn()
    document.body.addEventListener('keydown', downstream)
    onTestFinished(() => { document.body.removeEventListener('keydown', downstream) })
    const press = (): boolean => fireEvent.keyDown(document.body, { code: 'Digit1', altKey: true })
    expect(press()).toBe(true)
    expect(downstream).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(spy.index.mock.lastCall?.[1]).toBe(3)

    result = -1
    expect(press()).toBe(true)
    expect(downstream).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('dialog')).toBeNull()
    result = 3
    expect(press()).toBe(true)
    expect(downstream).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('dialog')).toBeNull()
    result = undefined
    expect(press()).toBe(true)
    expect(downstream).toHaveBeenCalledTimes(4)

    result = 1
    expect(press()).toBe(false)
    expect(downstream).toHaveBeenCalledTimes(4)
    expect(previewSrc()).toBe('blob:b')
    result = 0
    fireEvent.keyDown(window, { code: 'Digit1', altKey: true, repeat: true })
    expect(previewSrc()).toBe('blob:b')
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:a')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps composition, input, menu, modal, hidden, inert, aria-hidden, and non-hero guards', async () => {
    vi.useFakeTimers()
    const b = await bench(owner({
      attachments: [attachment('one')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    const spy = trackedPolicy({ modifier: 'alt' })
    b.register(spy.policy)
    const digit = { code: 'Digit1', key: '¡', altKey: true }
    expect(jump('Digit1', 'meta')).toBe(true)
    expect(fireEvent.keyDown(window, { ...digit, isComposing: true })).toBe(true)
    fireEvent.compositionStart(document.body)
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    fireEvent.compositionEnd(document.body)
    fireEvent.keyUp(document.body, { key: 'Enter' })

    const input = document.createElement('input')
    document.body.append(input)
    input.focus()
    expect(fireEvent.keyDown(input, digit)).toBe(true)
    input.blur()
    input.remove()

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    menu.remove()

    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    document.body.append(modal)
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    modal.remove()

    b.slot.container.setAttribute('hidden', '')
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    b.slot.container.removeAttribute('hidden')
    b.slot.container.setAttribute('inert', '')
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    b.slot.container.removeAttribute('inert')
    b.slot.container.setAttribute('aria-hidden', 'true')
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    b.slot.container.removeAttribute('aria-hidden')

    expect(fireEvent.keyDown(window, digit)).toBe(false)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.queryByText('1 / 1')).toBeNull()
    expect(screen.queryByRole('button', { name: '下一张图片' })).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    b.replace(owner({ attachments: [attachment('one')] }))
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    b.replace(owner({ attachments: [fileDraft('only-file')], rememberHeroComposer: vi.fn(() => vi.fn()) }))
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(fireEvent.keyDown(window, digit)).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the policy inactive outside the main Hero or without images', async () => {
    vi.useFakeTimers()
    const policy = trackedPolicy({ modifier: 'alt' })
    const b = await bench(owner({ attachments: [attachment('a')] }))
    b.register(policy.policy)
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    b.update({ attachments: [], rememberHeroComposer: vi.fn(() => vi.fn()) })
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    b.update({ attachments: [fileDraft('only-file')] })
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('preserves mouse, arrow keys, and Escape without any registered policy', async () => {
    vi.useFakeTimers()
    const restore = vi.fn()
    const rememberHeroComposer = vi.fn(() => restore)
    await bench(owner({
      attachments: [attachment('a'), attachment('b'), attachment('c')],
      rememberHeroComposer,
    }))
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    const second = screen.getByRole('button', { name: 'b.png' })
    fireEvent.pointerEnter(second)
    act(() => { vi.advanceTimersByTime(300) })
    const bubble = screen.getByRole('tooltip', { hidden: true })
    expect(bubble.getAttribute('aria-label')).toBeNull()
    expect(bubble.textContent).toContain('查看原图')
    expect(bubble.textContent).not.toContain('Alt')
    fireEvent.pointerLeave(second)
    expect(fireEvent.keyDown(window, { code: 'Digit1', altKey: true })).toBe(true)
    expect(fireEvent.keyDown(window, { code: 'Digit1', metaKey: true })).toBe(true)
    expect(fireEvent.keyDown(window, { code: 'Digit2', key: '¡', altKey: true })).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    const first = screen.getByRole('button', { name: 'a.png' })
    expect(fireEvent.mouseDown(first)).toBe(false)
    fireEvent.click(first)
    expect(previewSrc()).toBe('blob:a')
    expect(screen.getByText('1 / 3')).toBeTruthy()
    expect(screen.getByRole('button', { name: '上一张图片' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '下一张图片' })).toBeTruthy()
    expect(fireEvent.keyDown(window, { key: 'ArrowLeft' })).toBe(false)
    expect(previewSrc()).toBe('blob:c')
    expect(screen.getByText('3 / 3')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(previewSrc()).toBe('blob:a')
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    expect(previewSrc()).toBe('blob:b')
    fireEvent.click(screen.getByRole('button', { name: '上一张图片' }))
    expect(previewSrc()).toBe('blob:a')
    expect(restore).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(restore).toHaveBeenCalledOnce()
    expect(rememberHeroComposer).toHaveBeenCalledOnce()
  })

  it('withdraws hints immediately when the policy reports disabled and keeps native preview controls', async () => {
    vi.useFakeTimers()
    const restore = vi.fn()
    const b = await bench(owner({
      attachments: [attachment('a'), attachment('b'), attachment('c')],
      rememberHeroComposer: vi.fn(() => restore),
    }))
    const disposeEnabled = b.register(trackedPolicy({ modifier: 'alt' }).policy)
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    const disabled = trackedPolicy({ keys: () => undefined, isHint: () => false, index: () => undefined })
    let disposeDisabled!: () => void
    act(() => { disposeEnabled(); disposeDisabled = b.navigation().register(disabled.policy) })
    expect(screen.queryByText('Alt1')).toBeNull()
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    const second = screen.getByRole('button', { name: 'b.png' })
    fireEvent.pointerEnter(second)
    act(() => { vi.advanceTimersByTime(300) })
    const bubble = screen.getByRole('tooltip', { hidden: true })
    expect(bubble.getAttribute('aria-label')).toBeNull()
    expect(bubble.textContent).toContain('查看原图')
    fireEvent.pointerLeave(second)
    fireEvent.click(second)
    expect(previewSrc()).toBe('blob:b')
    expect(screen.getByText('2 / 3')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('3 / 3')).toBeTruthy()
    expect(previewSrc()).toBe('blob:c')
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    expect(previewSrc()).toBe('blob:a')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(restore).toHaveBeenCalledOnce()
    act(() => { disposeDisabled() })
  })

  it('follows the previewed image id and closes the preview when that image disappears', async () => {
    const restore = vi.fn()
    const attachments = [attachment('a'), attachment('b'), attachment('c')]
    const b = await bench(owner({ attachments, rememberHeroComposer: vi.fn(() => restore) }))
    const spy = trackedPolicy({ modifier: 'alt' })
    b.register(spy.policy)
    expect(jump('Digit2', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    expect(screen.getByText('2 / 3')).toBeTruthy()

    b.update({ attachments: [attachment('b'), attachment('c')] })
    expect(previewSrc()).toBe('blob:b')
    expect(screen.getByText('1 / 2')).toBeTruthy()
    b.update({ attachments: [attachment('c'), attachment('b')] })
    expect(previewSrc()).toBe('blob:b')
    expect(screen.getByText('2 / 2')).toBeTruthy()
    b.update({ attachments: [attachment('c')] })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(restore).toHaveBeenCalledOnce()

    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:c')
    expect(screen.queryByText('1 / 1')).toBeNull()
    expect(spy.index.mock.lastCall?.[1]).toBe(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('caps direct policy selection at nine while mouse-opened previews reach every image', async () => {
    vi.useFakeTimers()
    document.documentElement.dataset.platform = 'darwin'
    const attachments = Array.from({ length: 10 }, (_, index) => attachment(String(index + 1)))
    const b = await bench(owner({ attachments, rememberHeroComposer: vi.fn(() => vi.fn()) }))
    b.register(trackedPolicy({ modifier: 'meta' }).policy)
    const first = screen.getByRole('button', { name: '1.png' })
    expect(fireEvent.mouseDown(first)).toBe(false)
    fireEvent.click(first)
    expect(screen.getByText('1 / 10')).toBeTruthy()
    expect(jump('Digit9', 'alt')).toBe(true)
    expect(screen.getByText('1 / 10')).toBeTruthy()
    expect(jump('Digit9', 'meta')).toBe(false)
    expect(screen.getByText('9 / 10')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('10 / 10')).toBeTruthy()
    expect(jump('Digit0', 'meta')).toBe(true)
    expect(screen.getByText('10 / 10')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    const tenth = screen.getByRole('button', { name: '10.png' })
    fireEvent.pointerEnter(tenth)
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByRole('tooltip', { hidden: true }).getAttribute('aria-label')).toBeNull()
    fireEvent.pointerLeave(tenth)
    b.replace(owner({ attachments }))
    expect(jump('Digit1', 'meta')).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('cancels a pending hint timer and removes listeners when the attachment plugin unmounts', async () => {
    vi.useFakeTimers()
    const restore = vi.fn()
    const b = await bench(owner({
      attachments: [attachment('a')],
      rememberHeroComposer: vi.fn(() => restore),
    }))
    const spy = trackedPolicy({ modifier: 'alt' })
    b.register(spy.policy)
    hold('alt')
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.queryByText('Alt1')).toBeNull()
    await b.feature.dispose()
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('Alt1')).toBeNull()
    spy.index.mockClear()
    expect(fireEvent.keyDown(window, { code: 'Digit1', altKey: true })).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(spy.index).not.toHaveBeenCalled()
    expect(b.runtime.ctx.get('imageNavigation')).toBeUndefined()
  })

  it('immediately withdraws a visible hint when the attachment plugin unmounts', async () => {
    vi.useFakeTimers()
    const b = await bench(owner({
      attachments: [attachment('a')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    b.register(trackedPolicy({ modifier: 'alt' }).policy)
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    await b.feature.dispose()
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
  })

  it('keeps the later registration of one policy object active after withdrawing the earlier wrapper', async () => {
    vi.useFakeTimers()
    const b = await bench(owner({
      attachments: [attachment('a'), attachment('b')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    const policyA = trackedPolicy({
      modifier: 'alt',
      hintDelayMs: 50,
      keys: index => index < 9 ? ['A', String(index + 1)] : undefined,
    })
    const policyB = trackedPolicy({
      modifier: 'alt',
      hintDelayMs: 80,
      keys: index => index < 9 ? ['B', String(index + 1)] : undefined,
      index: (event, count) => event.altKey && !event.metaKey && event.code === 'Digit1' && count > 1
        ? 1
        : undefined,
    })
    const disposeA1 = b.register(policyA.policy)
    const disposeB = b.register(policyB.policy)
    const disposeA2 = b.register(policyA.policy)

    hold('alt')
    act(() => { vi.advanceTimersByTime(50) })
    expect(screen.getByText('A1')).toBeTruthy()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:a')
    fireEvent.keyDown(window, { key: 'Escape' })

    act(() => { disposeA1() })
    hold('alt')
    act(() => { vi.advanceTimersByTime(50) })
    expect(screen.getByText('A1')).toBeTruthy()
    expect(screen.queryByText('B1')).toBeNull()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:a')
    fireEvent.keyDown(window, { key: 'Escape' })

    act(() => { disposeA2() })
    hold('alt')
    act(() => { vi.advanceTimersByTime(79) })
    expect(screen.queryByText('B1')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByText('B1')).toBeTruthy()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    fireEvent.keyDown(window, { key: 'Escape' })

    act(() => { disposeB() })
    hold('alt')
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('B1')).toBeNull()
    release('alt')
    expect(jump('Digit1', 'alt')).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps policy registrations scoped to their own Client attachment render', async () => {
    const first = await bench(owner({
      attachments: [attachment('a')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    const second = await bench(owner({
      attachments: [attachment('a')],
      rememberHeroComposer: vi.fn(() => vi.fn()),
    }))
    first.register(trackedPolicy({ modifier: 'alt' }).policy)
    const secondButton = within(second.slot.container).getByRole('button', { name: 'a.png' })
    secondButton.focus()
    expect(fireEvent.keyDown(secondButton, { code: 'Digit1', altKey: true })).toBe(true)
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
    const firstButton = within(first.slot.container).getByRole('button', { name: 'a.png' })
    firstButton.focus()
    expect(fireEvent.keyDown(firstButton, { code: 'Digit1', altKey: true })).toBe(false)
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
  })
})

type HiddenMode =
  | 'ancestor-display'
  | 'candidate-display'
  | 'ancestor-hidden'
  | 'candidate-hidden'
  | 'ancestor-visibility-hidden'
  | 'ancestor-visibility-collapse'
  | 'candidate-visibility-hidden'

const HIDDEN_MODES: readonly HiddenMode[] = [
  'ancestor-display', 'candidate-display', 'ancestor-hidden', 'candidate-hidden',
  'ancestor-visibility-hidden', 'ancestor-visibility-collapse', 'candidate-visibility-hidden',
]

const VISIBLE_BLOCKERS = ['listbox', 'menu', 'menu-popup', 'dialog'] as const

/** Retained history-search DOM: a listbox inside the closed search panel. */
function HistoryPopup({ open, hiddenMode }: { readonly open: boolean; readonly hiddenMode: HiddenMode }) {
  const isAncestor = hiddenMode.startsWith('ancestor-')
  const kind = hiddenMode.replace(/^(ancestor|candidate)-/u, '')
  const style = open ? undefined
    : kind === 'display' ? { display: 'none' }
      : kind === 'visibility-hidden' ? { visibility: 'hidden' as const }
        : kind === 'visibility-collapse' ? { visibility: 'collapse' as const }
          : undefined
  const hiddenAttr = !open && kind === 'hidden' ? true : undefined
  return (
    <div data-history-search="" style={isAncestor ? style : undefined} hidden={isAncestor ? hiddenAttr : undefined}>
      <div data-history-search-body="">
        <input type="search" aria-label="Search conversations" />
        <div role="listbox" aria-label="Conversation history"
          style={isAncestor ? undefined : style} hidden={isAncestor ? undefined : hiddenAttr}>
          <div role="option" aria-selected={false}>Earlier conversation</div>
        </div>
      </div>
    </div>
  )
}

function VisibleBlocker({ kind }: { readonly kind: typeof VISIBLE_BLOCKERS[number] }) {
  if (kind === 'listbox') {
    return <div role="listbox" aria-label="Open picker"><div role="option" aria-selected={false}>Option</div></div>
  }
  if (kind === 'menu') return <div role="menu"><button type="button" role="menuitem">Entry</button></div>
  if (kind === 'menu-popup') return <div data-menu-popup=""><button type="button">Entry</button></div>
  return <div role="dialog" aria-modal="true" aria-label="Dialog" />
}

async function hiddenBench() {
  const restore = vi.fn()
  const rememberHeroComposer = vi.fn(() => restore)
  const b = await bench(owner({
    attachments: [attachment('a'), attachment('b'), attachment('c')],
    rememberHeroComposer,
  }), makePolicy({ modifier: 'alt' }))
  return { ...b, rememberHeroComposer, restore }
}

describe('image shortcuts with retained hidden popup nodes', () => {
  it('blocks hints and direct selection while the history search listbox is visible', async () => {
    vi.useFakeTimers()
    const b = await hiddenBench()
    render(<HistoryPopup open hiddenMode="ancestor-display" />)
    const first = screen.getByRole('button', { name: 'a.png' })
    first.focus()
    hold('alt')
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit2', 'alt')).toBe(true)
    expect(previewDialog()).toBeUndefined()
    expect(b.rememberHeroComposer).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(first)
  })

  it.each(HIDDEN_MODES)('allows hints and selection when the history listbox is %s', async (hiddenMode) => {
    vi.useFakeTimers()
    const b = await hiddenBench()
    render(<HistoryPopup open={false} hiddenMode={hiddenMode} />)
    expect(document.querySelector('[role="listbox"]')).not.toBeNull()
    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    expect(screen.getByText('Alt2')).toBeTruthy()
    release('alt')
    expect(jump('Digit2', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    expect(b.restore).toHaveBeenCalledOnce()
  })

  it.each(VISIBLE_BLOCKERS)('keeps blocking when a hidden listbox coexists with a visible %s', async (kind) => {
    vi.useFakeTimers()
    const b = await hiddenBench()
    render(<><HistoryPopup open={false} hiddenMode="ancestor-display" /><VisibleBlocker kind={kind} /></>)
    const first = screen.getByRole('button', { name: 'a.png' })
    first.focus()
    hold('alt')
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit2', 'alt')).toBe(true)
    expect(previewDialog()).toBeUndefined()
    expect(b.rememberHeroComposer).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(first)
  })

  it('keeps a computed-visible listbox under a visibility:hidden ancestor blocking', async () => {
    vi.useFakeTimers()
    const b = await hiddenBench()
    render(
      <div style={{ visibility: 'hidden' }}>
        <div role="listbox" aria-label="Visible history" style={{ visibility: 'visible' }}>
          <div role="option" aria-selected={false}>Earlier conversation</div>
        </div>
      </div>,
    )
    hold('alt')
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.queryByText('Alt1')).toBeNull()
    release('alt')
    expect(jump('Digit2', 'alt')).toBe(true)
    expect(previewDialog()).toBeUndefined()
    expect(b.rememberHeroComposer).not.toHaveBeenCalled()
  })

  it.each(['opacity', 'zero-size', 'aria-hidden'] as const)('does not treat %s alone as a hidden popup', async (kind) => {
    const b = await hiddenBench()
    render(
      <div role="listbox" aria-label="Retained picker" aria-hidden={kind === 'aria-hidden' ? true : undefined}
        style={kind === 'opacity' ? { opacity: 0 } : kind === 'zero-size' ? { width: 0, height: 0 } : undefined}>
        <div role="option" aria-selected={false}>Option</div>
      </div>,
    )
    expect(jump('Digit2', 'alt')).toBe(true)
    expect(previewDialog()).toBeUndefined()
    expect(b.rememberHeroComposer).not.toHaveBeenCalled()
  })

  it('uses checkVisibility with visibility semantics when available', async () => {
    const visibilityOptions: (boolean | undefined)[] = []
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility')
    Object.defineProperty(Element.prototype, 'checkVisibility', {
      configurable: true,
      value: function (this: Element, options?: { visibilityProperty?: boolean }) {
        visibilityOptions.push(options?.visibilityProperty)
        return this.getAttribute('data-test-check-visible') !== 'false'
      },
    })
    onTestFinished(() => {
      if (original === undefined) Reflect.deleteProperty(Element.prototype, 'checkVisibility')
      else Object.defineProperty(Element.prototype, 'checkVisibility', original)
    })
    vi.useFakeTimers()
    const b = await hiddenBench()
    const hidden = document.createElement('div')
    hidden.setAttribute('role', 'listbox')
    hidden.setAttribute('data-test-check-visible', 'false')
    document.body.append(hidden)
    onTestFinished(() => { hidden.remove() })

    hold('alt')
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByText('Alt1')).toBeTruthy()
    release('alt')
    expect(jump('Digit2', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(b.restore).toHaveBeenCalledOnce()
    expect(visibilityOptions).toContain(true)

    const ancestor = document.createElement('div')
    ancestor.style.visibility = 'hidden'
    const visible = document.createElement('div')
    visible.setAttribute('role', 'listbox')
    visible.style.visibility = 'visible'
    ancestor.append(visible)
    document.body.append(ancestor)
    onTestFinished(() => { ancestor.remove() })
    expect(jump('Digit2', 'alt')).toBe(true)
    expect(previewDialog()).toBeUndefined()
  })

  it('keeps focus, IME, and hidden-rail guards and resumes with a retained hidden listbox', async () => {
    const b = await hiddenBench()
    render(<HistoryPopup open={false} hiddenMode="ancestor-display" />)
    const input = document.createElement('input')
    document.body.append(input)
    input.focus()
    expect(jump('Digit2', 'alt')).toBe(true)
    expect(previewDialog()).toBeUndefined()
    input.blur()
    input.remove()
    fireEvent.compositionStart(document.body)
    expect(fireEvent.keyDown(window, { code: 'Digit2', altKey: true, isComposing: true })).toBe(true)
    fireEvent.compositionEnd(document.body)
    fireEvent.keyUp(document.body, { key: 'Enter' })
    b.slot.container.setAttribute('hidden', '')
    expect(jump('Digit2', 'alt')).toBe(true)
    b.slot.container.removeAttribute('hidden')
    expect(b.rememberHeroComposer).not.toHaveBeenCalled()
    expect(jump('Digit2', 'alt')).toBe(false)
    expect(previewSrc()).toBe('blob:b')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewDialog()).toBeUndefined()
    expect(b.restore).toHaveBeenCalledOnce()
  })
})
