/**
 * Layout plugin, browser half: one register() call contributes AppFrame into
 * the runtime's built-in 'root' slot and, in the same breath, declares the
 * child slots (declaration = exclusive render authority), seats the
 * layout store (panel geometry, whose widths persist in localStorage), and
 * wires the panel-action service face.
 * ctx.layout selects the main panel and controls column geometry; Session
 * selection belongs to the Session Controller. A second effect seats the theme
 * presenter, which projects ctx.theme snapshots onto document.body.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore, windowViewStorage } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PanelInfo } from './service.ts'
import { AppFrame, frameGeometry } from './AppFrame.tsx'
import type { AppFrameInjected } from './AppFrame.tsx'
import { createLayoutStore, LAYOUT_WIDTHS_STORAGE_KEY, saveLayoutWidths } from './stores.ts'
import { adjacentFocusRegion, LayoutController, type FocusRegion } from './service.ts'
import type { ShortcutBinding, ShortcutCommand, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { en, ja, es, fr, de, ru, pt, zh } from './shortcut-locales.ts'
import { ThemePresenter } from './theme-presenter.ts'
import { ShellFocusNavigator, focusRegionOf, type SidebarRightFocusFace } from './focus-regions.ts'

// Contract exports only (export-convergence rule: cross-package consumers
// keep a symbol exported; test-only/package-internal symbols live off /src).
// ILayout: the ctx.layout face consumers and test fakes type against.
// OwnerShare contracts below are the render-side halves registrants compose
// against; the frame components and the store factory are package-internal.
export { LayoutController } from './service.ts'
export type { ILayout, MainPanelId, PanelInfo } from './service.ts'

/** Selector hook over root-scoped panel selection. */
export type UsePanelInfo = SnapshotSelectorHook<PanelInfo>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The outward face only; the concrete service stays inside this plugin. */
    layout: import('./service.ts').ILayout
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Layout keyboard command labels. */
    'shortcuts.layout': keyof typeof zh
  }

  interface GlobalStandardProps {
    /** Subscribe to the selected main panel independently of parent renders. */
    usePanelInfo: UsePanelInfo
  }

  interface SlotMap {
    // The 'root' entry itself is the runtime's built-in slot (declared
    // there); these are the frame's children, declared by the same
    // register() call that contributes AppFrame. Session owners never pass
    // sessionId: the framework injects it as a standard prop.
    /**
     * The whole left column. OCCUPIED by ui-sidebar's SidebarRoot, which
     * declares the workspace and settings seats inside it — registering here
     * replaces the navigation column outright rather than adding to it, and
     * the seats it declares disappear with it. To add something to the
     * sidebar, register into one of those inner seats instead.
     *
     * The occupant receives the frame's collapsed state, width and drawer mode.
     * Drawer content stays mounted while hidden; other browser columns retain
     * a compact control rail while collapsed.
     */
    'sidebar': { kind: 'single'; scope: 'root'; owner: SidebarOwnerProps }
    /**
     * Central panel selected by sidebar entry id. The reserved `conversation`
     * key hosts the Conversation; other keys receive no Session binding.
     */
    'main': { kind: 'keyed'; scope: 'root' }
    /**
     * The right column: a track the centre makes room for, or nothing. OCCUPIED
     * by the right Sidebar, which uses the resolved column width in normal
     * mode and covers the viewport in fullscreen, retaining the wide-screen
     * column reservation underneath.
     *
     * Whether the panel is shown, and whether it takes a track, is the
     * occupant's own recorded business — it reports the composition of its
     * expanded and presentation state through `ctx.layout`, and the frame sizes
     * the track and places the resize handle from that. The expand control is
     * not this column's: it is a button in the conversation header. The root
     * occupant decides when to render its Session-bound content.
     */
    'rightbar': { kind: 'single'; scope: 'root'; owner: RightbarOwnerProps }
    /**
     * Full-width bottom content below all three columns. Its rendered height
     * reduces the columns' available height; empty content reserves no space.
     * The occupant owns its height, visibility, and controls. It receives no
     * Session binding and remains mounted across main-panel navigation.
     */
    'shell.bottom': { kind: 'single'; scope: 'root' }
    /**
     * Frame-wide floating layer, above every column and outside their scroll
     * containers. Deliberately generic and unowned by any feature: a badge, a
     * toast stack or a status pill all belong here, and entries order among
     * themselves. The layer itself is click-through — entries opt back into
     * pointer events — so an occupant never blocks the app underneath.
     *
     * This is the additive seat for a frame-wide surface of your own: a fresh
     * `id` is added beside the shipped entries instead of replacing them.
     */
    'shell.overlay': { kind: 'list'; scope: 'root' }
    /**
     * Window-chrome seat at the frame's top-left, over every main panel.
     * Mounted for narrow drawers and collapsed macOS desktop sidebars. macOS
     * traffic lights sit before it outside native fullscreen; browser controls
     * start at the frame edge.
     * OCCUPIED by ui-sidebar's reopen/New Session controls.
     *
     * While the seat is mounted the frame publishes
     * `--dsh-frame-leading-clearance` (the inline inset the seat's band
     * occupies, measured from the frame's left edge); a main panel whose
     * content reaches the top-left corner pads by it so nothing lands under
     * the lights or the controls.
     */
    'shell.leading': { kind: 'single'; scope: 'root' }
  }
}

// OwnerShare contracts — the render-side share the slot owner supplies at
// renderSlot. Registrants IMPORT these and compose their full component props
// from the framework-derived shares. Conversation business state and actions arrive through
// framework-standard hooks and each registrant's inject face, not owner props.

/** Sidebar owner share: live column state from the frame's concession solve. */
export interface SidebarOwnerProps {
  /** True when closed; a drawer is hidden, while other browser columns retain a rail. */
  collapsed: boolean
  /** Rendered sidebar width in px; a hidden drawer retains its expanded width. */
  width: number
  /** Present the retained sidebar content as an overlay drawer. */
  drawer: boolean
  /**
   * True while the frame eases its column tracks after a collapse, expand, or fold change, and false during a
   * resize drag or a viewport change; a sidebar that sets its own width eases it on the same curve meanwhile.
   */
  animating: boolean
}

/** Right column owner share: resolved normal geometry and opening eligibility. */
export interface RightbarOwnerProps {
  /** Resolved normal panel width in px, not the saved preference; zero if it cannot fit. */
  width: number
  /** Current frame width in px. */
  viewportWidth: number
  /**
   * Whether a normal right panel can retain 300px beside a 400px center.
   * Before a narrow opening, includes the space from collapsing the left sidebar.
   */
  canShow: boolean
}

/** Required services (cordis fiber inject — the loader passes all module exports as an object plugin). */
export const inject = ['slots', 'theme', 'locale', 'shortcuts']

type BindingModifier = 'primary' | 'control' | 'alt' | 'shift' | 'meta'

function focusBinding(code: string): ShortcutCommand['defaults'] {
  const desktop = (modifiers: readonly BindingModifier[]): ShortcutBinding => ({ code, modifiers })
  return {
    'desktop:macos': desktop(['control']),
    'desktop:windows': desktop(['control']),
    'desktop:linux': desktop(['control']),
    'web:macos': desktop(['primary', 'alt']),
    'web:windows': desktop(['primary', 'alt']),
    'web:linux': desktop(['primary', 'alt']),
  }
}

/**
 * Client plugin body: provide ctx.layout, then one register() call — AppFrame
 * into 'root' with its child-slot declarations, the layout store seat,
 * and the shared root instance supplying commands and the panel-info source.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('shortcuts.layout', { zh, en, ja, es, fr, de, ru, pt }), 'layout: command labels')
  const t = ctx.locale.bind('shortcuts.layout')

  ctx.effect(() => {
    // Headless profiles can instantiate client registrations without browser media APIs.
    const query = typeof matchMedia === 'function'
      ? matchMedia('(device-posture: folded) and (orientation: landscape)') : undefined
    const foldedLandscape: HostObservable<boolean> = {
      getSnapshot: () => query?.matches ?? false,
      subscribe: (listener) => {
        query?.addEventListener('change', listener)
        return () => { query?.removeEventListener('change', listener) }
      },
    }
    const desktop = (globalThis as typeof globalThis & { dshDesktop?: { windowRestore?: { id: string; layout: boolean } } }).dshDesktop
    const restore = Boolean(desktop?.windowRestore?.id && desktop.windowRestore.layout)
    const savedWidths = createSnapshotStore<unknown>(null, { persist: {
      name: LAYOUT_WIDTHS_STORAGE_KEY, ...(restore ? { storage: windowViewStorage } : {}),
    } })
    const handle = createLayoutStore(savedWidths.getSnapshot(), restore)
    const instance = handle.create()
    const store: typeof handle = { ...handle, create: () => instance }
    const disposeWidths = saveLayoutWidths(instance, savedWidths)
    const retainMainPanels = (): void => {
      instance.actions.retainMainPanels(ctx.slots.entries('main').flatMap(entry =>
        entry.options.key === undefined ? [] : [entry.options.key]))
    }
    const panelInfo: HostObservable<PanelInfo> = {
      getSnapshot: () => instance.getSnapshot().panelInfo,
      subscribe: listener => instance.subscribe(listener),
    }
    const sidebarOccupied: HostObservable<boolean> = {
      getSnapshot: () => ctx.slots.entries('sidebar').length > 0,
      subscribe: listener => ctx.slots.subscribe('sidebar', listener),
    }
    const layout = new LayoutController(instance.actions, id =>
      ctx.slots.entries('main').some(entry => entry.options.key === id), panelInfo)
    const disposePanelInfo = ctx.slots.provideRoot({ hooks: { panelInfo: layout.panelInfo } })
    const disposeService = ctx.reflect.provide('layout', layout)
    const disposeRegistration = ctx.slots.register({
      name: 'root',
      locale: 'common',
      children: {
        'sidebar': { kind: 'single', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'rightbar': { kind: 'single', scope: 'root' },
        'shell.bottom': { kind: 'single', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'shell.leading': { kind: 'single', scope: 'root' },
      },
      store,
      inject: (): AppFrameInjected => ({ hooks: { foldedLandscape, sidebarOccupied } }),
    }, AppFrame)
    const disposeShortcut = ctx.shortcuts.register({
      id: 'sidebar.left.toggle' as ShortcutCommandId, label: () => t('toggle'), aliases: ['sidebar', 'toggle left sidebar'],
      defaults: {
        'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
        'web:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable'], modals: ['sidebar'],
      resolve: ({ modal }) => modal !== null && modal !== 'sidebar'
        ? { status: 'pass' }
        : { status: 'handled', run: () => { layout.toggleSidebar() } },
    })
    const focusNavigator = new ShellFocusNavigator({
      document: () => (typeof document === 'undefined' ? undefined : document),
      toggleSidebar: () => { layout.toggleSidebar() },
      rightbar: () => ctx.get('sidebarRight') as SidebarRightFocusFace | undefined,
    })
    const registerFocusShortcut = (
      direction: 'left' | 'right',
      id: string,
      labelKey: 'focusLeft' | 'focusRight',
    ): (() => void) => {
      const command: ShortcutCommand = {
        id: id as ShortcutCommandId,
        label: () => t(labelKey),
        aliases: direction === 'left' ? ['聚焦左侧栏', 'focus left'] : ['聚焦右侧栏', 'focus right'],
        defaults: focusBinding(direction === 'left' ? 'KeyH' : 'KeyL'),
        regions: ['page', 'editable'],
        modals: [],
        dispatch: 'local',
        resolve: (context) => {
          if (context.source === 'iframe' || context.source === 'webview') return { status: 'pass' }
          if (context.region === 'terminal' || context.modal !== null) return { status: 'pass' }
          if (typeof document === 'undefined') return { status: 'pass' }
          const element = context.target ?? document.activeElement
          const protectedAncestor = element?.closest('iframe, webview, [inert], [role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"]') ?? null
          if (protectedAncestor !== null) return { status: 'pass' }
          if (context.region === 'editable') {
            const editor = focusNavigator.adjacentComposer(element, direction)
            if (editor === undefined) return { status: 'pass' }
            return { status: 'handled', run: () => {
              editor.dispatchEvent(new Event('dsh:focus-composer'))
              if (editor.ownerDocument.activeElement !== editor) editor.focus({ preventScroll: true })
            } }
          }
          const current: FocusRegion = focusRegionOf(element)
          const next = adjacentFocusRegion(current, direction)
          if (next === undefined) return { status: 'handled', run: () => {} }
          return { status: 'handled', run: () => { focusNavigator.move(current, next) } }
        },
      }
      return ctx.shortcuts.register(command)
    }
    const registerResize = (key: 'widenRightbar' | 'narrowRightbar'): (() => void) => {
      const widen = key === 'widenRightbar'
      const web: ShortcutBinding = { code: widen ? 'ArrowLeft' : 'ArrowRight', modifiers: ['control', 'alt'] }
      const desktop: ShortcutBinding = { code: widen ? 'KeyH' : 'KeyL', modifiers: ['control', 'alt'] }
      return ctx.shortcuts.register({
        id: `layout.${key}` as ShortcutCommandId,
        label: () => t(key), aliases: ['resize right sidebar', '调整右侧边栏宽度'],
        defaults: {
          'web:macos': web, 'web:windows': web, 'web:linux': web,
          'desktop:macos': desktop, 'desktop:windows': desktop, 'desktop:linux': desktop,
        },
        regions: ['page', 'editable'], modals: [], dispatch: 'local', allowRepeat: true,
        resolve: ({ source, region, modal, target }) => {
          if (typeof document === 'undefined' || source === 'iframe' || source === 'webview'
            || region === 'terminal' || modal !== null) return { status: 'pass' }
          const element = target ?? document.activeElement
          if (element?.closest('iframe, webview, [inert], [aria-modal="true"], [data-menu-popup], [role="menu"]')
            || (region === 'editable' && !element?.closest('[data-composer-input]'))) return { status: 'pass' }
          const info = instance.getSnapshot().layoutInfo
          if (!info.rightbarShown || info.rightbarFullscreen) return { status: 'pass' }
          const occupied = sidebarOccupied.getSnapshot()
          const folded = foldedLandscape.getSnapshot()
          const width = frameGeometry(info, occupied, folded).normal.rightbar
          if (width === 0) return { status: 'pass' }
          return { status: 'handled', run: () => {
            const rightbar = width + (widen ? 32 : -32)
            const next = frameGeometry({ ...info, rightbar }, occupied, folded).normal.rightbar
            if (next !== width) instance.actions.setRightbar(next)
          } }
        },
      })
    }
    const disposeLayoutShortcuts = [
      registerFocusShortcut('left', 'layout.focusLeft', 'focusLeft'),
      registerFocusShortcut('right', 'layout.focusRight', 'focusRight'),
      registerResize('widenRightbar'),
      registerResize('narrowRightbar'),
    ]
    const disposePanels = ctx.slots.subscribe('main', retainMainPanels)
    retainMainPanels()
    return () => {
      for (const dispose of disposeLayoutShortcuts.reverse()) dispose()
      disposeShortcut()
      layout.dispose()
      disposePanels()
      disposeRegistration()
      disposePanelInfo()
      disposeWidths()
      // provide()'s disposer settles asynchronously; teardown is synchronous fire-and-forget.
      void disposeService()
    }
  }, 'ui-layout: service + root registration')

  // Theme presentation: pure DOM writes from resolved snapshots — initial
  // state through the getter once, then event-driven only; no React path.
  ctx.effect(() => {
    const presenter = new ThemePresenter()
    presenter.start()
    presenter.apply(ctx.theme.getTheme())
    const off = ctx.on('theme/change', (snapshot) => { presenter.apply(snapshot) })
    return () => {
      off()
      presenter.dispose()
    }
  }, 'ui-layout: theme presenter')
}
