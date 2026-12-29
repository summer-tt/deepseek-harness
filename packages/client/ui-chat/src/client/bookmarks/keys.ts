/** Window-local bookmark sequences, after editor and modal input arbitration. */
import type { ShortcutCommandId, ShortcutFixedInput, ShortcutGesture, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'

/** Navigation within an active bookmark preview. Letters remain available as destinations. */
export type BookmarkMove = 'up' | 'down' | 'lineUp' | 'lineDown' | 'headingUp' | 'headingDown' | 'home' | 'end' | 'pageUp' | 'pageDown'

/** The Chat owner resolves the reading occurrence from the original input target. */
export interface BookmarkKeyCallbacks {
  label(): string
  /** Localized label for the fixed Alt+B bookmark search reference. */
  openLabel(): string
  enabled(target: Element | null): boolean
  run(command: string, target: Element | null): void
  move?(direction: BookmarkMove): void
  /** Empty prefix requests composer-mode help. Null closes the hint. */
  hint(prefix: string | null, target: Element | null): void
}

type KeyboardService = Pick<Shortcuts, 'register' | 'registerFixed' | 'observeFixedInput' | 'describeBinding'>
const protectedLayer = [
  '.xterm', '.monaco-editor', '.cm-editor', 'iframe', 'webview', '[data-composer-overlay]', '[hidden]',
  '[aria-hidden="true"]', '[inert]', '[data-approval-key]', '[role="dialog"]', '[role="menu"]', '[data-menu-popup]',
].join(', ')
const controls = [
  'input', 'textarea', 'select', 'button', 'a[href]', '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]', '[role="button"]', '[role="combobox"]', '[data-composer-input]', '[data-composer-seat]',
  '[data-composer-card]', '[data-conversation-region="composer"]',
].join(', ')
const standard = { code: 'KeyM', modifiers: ['control', 'alt'] } as const
const mac = { code: 'KeyM', modifiers: ['control', 'meta', 'shift'] } as const
const openBinding = { code: 'KeyB', modifiers: ['alt'] } as const

function character({ code, shift }: ShortcutGesture): string {
  if (/^Key[A-Z]$/u.test(code)) return shift ? code.slice(3) : code.slice(3).toLowerCase()
  if (shift) return code === 'Slash' ? '?' : ''
  if (code === 'Quote') return "'"
  if (code === 'BracketLeft') return '['
  if (code === 'BracketRight') return ']'
  return ''
}

function composer(target: Element): boolean {
  return target.matches('[data-composer-input][contenteditable="true"]')
    && target.getAttribute('aria-disabled') !== 'true' && target.ownerDocument.activeElement === target
}

// Remote bookmark services can mount after other fixed input observers.
const pendingTargets = new WeakSet<Element>()

/**
 * Check whether another Chat shortcut must yield to a bookmark suffix.
 * @param target - Original focused keyboard target.
 * @returns Whether this target is awaiting the next bookmark key.
 */
export function awaitingBookmarkKey(target: Element): boolean {
  return pendingTargets.has(target)
}

function movement({ code, shift }: ShortcutGesture): BookmarkMove | undefined {
  if (code === 'ArrowUp') return shift ? 'lineUp' : 'up'
  if (code === 'ArrowDown') return shift ? 'lineDown' : 'down'
  if (shift) return undefined
  switch (code) {
    case 'ArrowLeft': return 'headingUp'
    case 'ArrowRight': return 'headingDown'
    case 'Home': return 'home'
    case 'End': return 'end'
    case 'PageUp': return 'pageUp'
    case 'PageDown': return 'pageDown'
    default: return undefined
  }
}

interface Pending {
  readonly target: Element
  readonly temporary: boolean
  readonly prefix: string
  show?: ReturnType<typeof setTimeout>
  expire?: ReturnType<typeof setTimeout>
  shown: boolean
}

/**
 * Register the configurable composer command, the fixed Alt+B bookmark search reference, and sequence input.
 * @param ctx - Client scope with the keyboard service injected.
 * @param callbacks - localized command labels, target check, execution and non-focusing hints.
 * @returns disposer for the commands, pending sequence and listeners.
 */
export function installBookmarkKeys(ctx: { shortcuts: KeyboardService },
  callbacks: BookmarkKeyCallbacks): (() => void) & { cancel(): void } {
  const { shortcuts } = ctx
  let pending: Pending | undefined
  let disposed = false
  let lastKey: { code: string; target: Element } | undefined
  let activation = 0

  function reset(): void {
    const previous = pending
    if (!previous) return
    pending = undefined
    pendingTargets.delete(previous.target)
    clearTimeout(previous.show)
    clearTimeout(previous.expire)
    previous.target.removeEventListener('blur', reset)
    previous.target.ownerDocument.removeEventListener('keydown', cancelEscape)
    if (previous.shown) callbacks.hint(null, previous.target)
  }

  // Cancel after local controls, before the window's double-Escape stop observer can arm.
  function cancelEscape(event: KeyboardEvent): void {
    if (!pending || event.code !== 'Escape' || event.target !== pending.target || event.isComposing
      || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    reset()
  }

  function wait(target: Element, temporary: boolean, prefix: string): void {
    reset()
    pendingTargets.add(target)
    target.addEventListener('blur', reset)
    target.ownerDocument.addEventListener('keydown', cancelEscape)
    pending = { target, temporary, prefix, shown: prefix === 'm' }
    if (pending.shown) {
      callbacks.hint(prefix, target)
      return
    }
    pending.show = setTimeout(() => {
      if (!pending || !target.isConnected || !callbacks.enabled(target)) { reset(); return }
      pending.shown = true
      callbacks.hint(prefix, target)
    }, 350)
    pending.expire = setTimeout(reset, 2000)
  }

  function observe(input: ShortcutFixedInput): void {
    if (input.type === 'reset') { lastKey = undefined; reset(); return }
    const { context, gesture } = input
    const { target } = context
    if (!gesture.repeat) lastKey = undefined
    if (gesture.alt && !gesture.control && !gesture.meta && !gesture.shift && gesture.code === 'KeyB'
      && !gesture.defaultPrevented && !gesture.composing
      && context.source !== 'iframe' && context.source !== 'webview') {
      // A closer above us can unmount the original target before window bubble; use live focus then.
      const focus = target !== null && target.isConnected ? target : document.activeElement
      if (focus !== null) {
        const textInput = focus.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')
        const canOpen = context.modal === null && context.region !== 'terminal'
          && !focus.closest(protectedLayer) && (!textInput || composer(focus)) && callbacks.enabled(focus)
        if (canOpen || focus.closest('[data-bookmark-ui="manager"]') !== null) {
          // Consume every exact Alt+B on owned surfaces so Option+B never types into search; open once per press.
          input.consume()
          if (gesture.repeat) return
          if (canOpen) {
            cancel()
            callbacks.run('m?', focus)
          }
          return
        }
      }
    }
    if (gesture.defaultPrevented || gesture.composing || gesture.control || gesture.alt || gesture.meta
      || context.modal !== null || context.region === 'terminal' || !target?.isConnected
      || context.source === 'iframe' || context.source === 'webview' || (pending && pending.target !== target)) {
      reset()
      return
    }
    if (gesture.code === 'ShiftLeft' || gesture.code === 'ShiftRight') return
    if (lastKey?.code === gesture.code && lastKey.target === target) { input.consume(); return }
    const key = character(gesture)
    const prefix = pending?.prefix ?? ''
    const temporary = pending?.temporary ?? false
    const direction = prefix === 'm' ? movement(gesture) : undefined
    if ((!key && !direction) || (!prefix && !"md'[]".includes(key)) || target.closest(protectedLayer)
      || (temporary ? !composer(target) : context.region !== 'page' || target.closest(controls) !== null)
      || !callbacks.enabled(target)) { reset(); return }
    if (direction) {
      input.consume()
      callbacks.move?.(direction)
      return
    }
    // Only reserve the prefix. Suffix letters include existing page commands such as i.
    if (!prefix && !temporary && shortcuts.describeBinding({ code: gesture.code, modifiers: [] }).conflicts.length) return
    if (gesture.repeat) { input.consume(); return }
    const command = prefix + key
    // Keep dm pending so the existing dma sequence never deletes m. Use dmm for m.
    if (!prefix || command === 'dm') {
      input.consume()
      wait(target, temporary, command)
      return
    }
    if (/^(?:(?:m|dm?)[a-zA-Z]|'[a-zA-Z']|m\?|[\[\]]m)$/u.test(command)) {
      input.consume()
      lastKey = { code: gesture.code, target }
      if (prefix !== 'm') reset()
      // The controller needs the active preview until it captures the chosen position.
      try { callbacks.run(command, target) } finally { if (prefix === 'm') reset() }
    } else reset()
  }

  const unregister = shortcuts.register({
    id: 'chat.bookmarks.sequence' as ShortcutCommandId,
    label: () => callbacks.label(), aliases: ['bookmarks', '书签'], regions: ['editable'], modals: [], dispatch: 'local',
    defaults: {
      'desktop:macos': mac, 'desktop:windows': standard, 'desktop:linux': standard,
      'web:macos': mac, 'web:windows': standard, 'web:linux': standard,
    },
    resolve({ target, region, modal, source }) {
      if (region !== 'editable' || modal !== null || source === 'iframe' || source === 'webview'
        || !target?.isConnected || !composer(target) || target.closest(protectedLayer)
        || !callbacks.enabled(target)) return { status: 'pass' }
      return { status: 'handled', run() {
        // The keyboard adapter resets fixed sequences after capturing an editor command.
        const token = ++activation
        queueMicrotask(() => {
          if (token === activation && !disposed && target.isConnected && composer(target) && callbacks.enabled(target)) wait(target, true, '')
        })
      } }
    },
  })
  const unregisterOpen = shortcuts.registerFixed({
    id: 'chat.bookmarks.open' as ShortcutCommandId,
    label: () => callbacks.openLabel(), keys: shortcuts.describeBinding(openBinding).keys,
    bindings: [openBinding], group: 'application',
  })
  const unobserve = shortcuts.observeFixedInput(observe)
  function cancel(): void {
    activation++
    lastKey = undefined
    reset()
  }
  return Object.assign(() => {
    disposed = true
    unobserve()
    unregister()
    unregisterOpen()
    cancel()
  }, { cancel })
}
