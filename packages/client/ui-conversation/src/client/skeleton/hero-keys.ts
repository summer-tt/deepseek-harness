import { modalSelector, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'

const triggers = '[data-hero-host], [data-hero-workspace]'
const picker = '.hero-picker'
const editorSelector = '[data-composer-input][contenteditable="true"]'

/**
 * Resolve picker shortcuts on the visiting device.
 * @returns Whether Hero target shortcuts use the Mac Control key.
 */
export function macHeroKeys(): boolean {
  return typeof document !== 'undefined' && /darwin|mac|iphone|ipad/iu.test(document.documentElement.dataset.platform ?? navigator.platform)
}

/**
 * Keep a directional DOM selection only while its original editor and text nodes survive.
 * @param body - main conversation containing the draft.
 * @returns A focus action for dismissal of a picker or image preview.
 */
export function rememberHeroComposer(body: HTMLElement): () => void {
  const doc = body.ownerDocument
  const original = body.querySelector<HTMLElement>(editorSelector)
  const selection = doc.getSelection()
  const anchor = selection?.anchorNode
  const focus = selection?.focusNode
  const start = selection?.anchorOffset ?? 0
  const end = selection?.focusOffset ?? 0
  const scroll = original?.parentElement
  const top = scroll?.scrollTop ?? 0
  return () => {
    if (!body.isConnected) return
    const input = body.querySelector<HTMLElement>(editorSelector)
    if (!input) return
    input.focus({ preventScroll: true })
    if (input !== original || !anchor || !focus || !input.contains(anchor) || !input.contains(focus)) return
    const length = (node: Node) => node.nodeType === Node.TEXT_NODE ? node.nodeValue?.length ?? 0 : node.childNodes.length
    if (start <= length(anchor) && end <= length(focus)) selection.setBaseAndExtent(anchor, start, focus, end)
    if (scroll) scroll.scrollTop = top
  }
}

/**
 * Route Hero shortcuts through the same controls as pointer activation, including portalled menus.
 * @param body - current main Hero.
 * @returns Listener cleanup for this Hero occurrence.
 */
export function installHeroKeys(body: HTMLElement): () => void {
  const doc = body.ownerDocument
  const view = doc.defaultView ?? window
  const composition = observeComposition(doc)
  let restore: (() => void) | undefined
  let confirming = false
  let closing: MutationObserver | undefined
  const expanded = () => body.querySelector<HTMLButtonElement>(':is([data-hero-host], [data-hero-workspace])[aria-expanded="true"]')
  const afterClose = (button: HTMLButtonElement) => {
    closing?.disconnect()
    // Host selection may stay open for a network request. Observe the actual dismissal.
    closing = new MutationObserver(() => {
      if (button.isConnected && button.ariaExpanded === 'true') return
      closing?.disconnect()
      if (expanded() || doc.querySelector('[role="dialog"][aria-modal="true"]')) return
      const active = doc.activeElement
      if (active === doc.body || active?.matches(triggers)) restore?.()
      restore = undefined
    })
    closing.observe(button, { attributes: true, attributeFilter: ['aria-expanded'] })
    if (button.parentElement) closing.observe(button.parentElement, { childList: true })
  }
  const remember = (event: Event) => {
    closing?.disconnect()
    if (event.target instanceof Element && body.contains(event.target) && event.target.closest(triggers) && !expanded()) {
      restore = rememberHeroComposer(body)
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || composition.guards(event) || event.getModifierState('AltGraph') || !body.isConnected) return
    const active = doc.activeElement
    const open = expanded()
    if (event.key === 'Enter' && event.repeat && confirming) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (open && (event.key === 'Escape' || event.key === 'Enter') && (active?.closest(picker) || active === open)) {
      confirming = event.key === 'Enter'
      restore ??= rememberHeroComposer(body)
      afterClose(open)
      return
    }
    if (event.metaKey || (macHeroKeys() ? !event.ctrlKey || event.altKey || event.shiftKey
      : event.ctrlKey || !event.altKey || !event.shiftKey)) return
    const selector = event.code === 'KeyH' ? '[data-hero-host]' : event.code === 'KeyD' ? '[data-hero-workspace]' : undefined
    if (!selector || body.closest('[inert], [aria-hidden="true"]')) return
    if (!(open && active?.closest(picker))) {
      if (active !== doc.body && (!body.contains(active) || !active?.matches(`${editorSelector}, ${triggers}, [data-composer-card], [data-conversation-scroll]`))) return
      if (doc.querySelector(`${modalSelector}, [role="menu"], [role="listbox"]`)) return
    }
    const button = body.querySelector<HTMLButtonElement>(selector)
    if (!button || button.disabled) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    if (!open) restore = rememberHeroComposer(body)
    closing?.disconnect()
    if (open === button) afterClose(button)
    else if (open && !open.disabled) open.click()
    button.click()
  }
  const release = () => { confirming = false }
  view.addEventListener('pointerdown', remember, true)
  view.addEventListener('keydown', onKey, true)
  view.addEventListener('keyup', release, true)
  view.addEventListener('blur', release)
  return () => {
    composition.dispose()
    closing?.disconnect()
    view.removeEventListener('pointerdown', remember, true)
    view.removeEventListener('keydown', onKey, true)
    view.removeEventListener('keyup', release, true)
    view.removeEventListener('blur', release)
  }
}
