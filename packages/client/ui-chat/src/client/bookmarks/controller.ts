/** One bookmark controller per Client root, shared by its mounted Chat views. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { Bookmark, BookmarkPosition, BookmarkStatus } from '../../bookmark-types.ts'
import { adjacent, changeSet, compare, idOf, ReadingHistory, slot, type Visit } from './history.ts'
import { installBookmarkKeys } from './keys.ts'
import { BookmarkCursor } from './cursor.ts'
import { en, zh, type Notice } from './locale.ts'
import { mountMarkers } from './markers.ts'
import { capture, containing, createNavigation, visible, type Views } from './navigation.ts'
import { getPositionPreview, settlePosition } from './position.ts'
import { createBookmarkRepository } from './repository.ts'
import { registerBookmarkUI } from './ui/index.ts'
import type { BookmarkAction, BookmarkRow, BookmarkSnapshot } from './ui/types.ts'
import type { BookmarkViewport } from './viewport.ts'

const namespace = 'chatBookmarkNavigation'
const markerPreference = 'dsh.chat.bookmarks.showMarkers'

/** Bind keyboard commands, presentation and navigation to this Client instance.
 * @param ctx - owner of the Client effects.
 * @param views - mounted Chat occurrences in this window.
 */
export function installBookmarks(ctx: Context, views: Views): void {
  ctx.effect(() => ctx.locale.register(namespace, 'zh', zh), 'chat: bookmark Chinese notices')
  ctx.effect(() => ctx.locale.register(namespace, 'en', en), 'chat: bookmark English notices')
  const t = ctx.locale.bind(namespace)
  const state = createSnapshotStore<BookmarkSnapshot>({ open: false, rows: [], history: [] })
  const nav = createNavigation(ctx, views)
  const repository = createBookmarkRepository(ctx)
  const history = new ReadingHistory()
  const cursor = new BookmarkCursor()
  let keys: ReturnType<typeof installBookmarkKeys> | undefined
  const status = new WeakMap<BookmarkPosition, BookmarkStatus>()
  const markers = new Map<BookmarkViewport, ReturnType<typeof mountMarkers>>()
  const lifetime = new AbortController()
  let validating: AbortController | undefined
  let active: BookmarkViewport | undefined
  let navigation: AbortController | undefined
  let departure: Visit | undefined
  let manager: {
    visit?: Visit | undefined
    opener: Element | null
    selected?: string | undefined
    baseline: readonly Bookmark[]
  } | undefined
  let prefix: string | undefined
  let notice: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let showMarkers = true
  let saving = false
  let frame = 0
  let pendingObserver: MutationObserver | undefined
  const visits = new Map<string, Visit>()

  function current(target: Element | null = null, id?: string): BookmarkViewport | undefined {
    const mounted = views.bookmarkViewports().filter(visible)
    if (id) return mounted.find(v => v.sessionId === id)
    const direct = containing(views, target)
    if (direct && target?.closest('[data-composer-input]')) return direct
    if (active && mounted.includes(active)) return active
    return direct ?? mounted.find(v => v.variant === 'main')
  }

  function origin(target?: Element | null, id?: string): Visit | undefined {
    if (manager) return manager.visit
    if (departure) return departure
    const v = current(target, id)
    if (v) return capture(v, nav.router)
    return undefined
  }

  function row(id: string, p: BookmarkPosition, letter: string, note?: string): BookmarkRow {
    const access = nav.router.status(p.sessionId)
    const validity = access === 'ok' ? status.get(p) : access
    const hidden = validity === 'denied' || validity === 'unavailable' || validity === 'missing'
    const summaries = ctx.sessions.list.getSnapshot().byId
    const summary = hidden ? undefined : summaries[p.sessionId]
    const path: string[] = []
    const seen = new Set<string>()
    let parent = summary
    while (parent?.parentId && (parent.origin === 'side' || parent.origin === 'subagent') && !seen.has(parent.id)) {
      seen.add(parent.id)
      parent = summaries[parent.parentId]
      if (parent) path.unshift(parent.displayTitle)
    }
    const view = validity === 'ok' ? current(null, p.sessionId) : undefined
    const preview = view && (manager || letter) ? getPositionPreview(view.root, p) : undefined
    return {
      id, letter, sessionId: p.sessionId, title: summary?.displayTitle ?? letter,
      ...(path.length && { path: path.join(' › ') }), ...(preview && { preview }), ...(!hidden && note && { note }),
      ...(validity && validity !== 'ok' && { status: t(validity) }),
      restore: validity === 'ancestor' || validity === 'archived',
    }
  }

  function publish(): void {
    if (lifetime.signal.aborted) return
    const sessionId = manager?.visit?.position.sessionId ?? departure?.position.sessionId ?? current()?.sessionId
    const marks = [...repository.getSnapshot()].sort((a, b) => compare(a.position, b.position))
    const rows = marks.map((m, order) => ({ ...row(idOf(m), m.position, m.letter, m.note), order }))
    visits.clear()
    const recent = [...history.back].reverse().map((visit, i) => {
      const id = `visit:${i}`
      visits.set(id, visit)
      return row(id, visit.position, '')
    })
    const error = manager ? repository.getError() : null
    const failure = error === 'denied' ? 'denied' : 'unavailable'
    const message = notice ?? (error ? t(failure) : undefined)
    state.set({ open: !!manager, rows, history: recent, markers: showMarkers,
      ...(sessionId && { sessionId }), ...(prefix !== undefined && { prefix }), ...(message && { notice: message }),
      ...(manager?.selected && { selected: manager.selected }), undo: repository.canUndo(),
      busy: saving || !!navigation || (!!manager && repository.isLoading()) })
    for (const [view, layer] of markers) {
      layer.update(showMarkers ? marks.filter(m => m.position.sessionId === view.sessionId && nav.router.status(view.sessionId) === 'ok'
        && ['ok', 'pending'].includes(status.get(m.position) ?? '')) : [])
    }
  }

  function notify(key: Notice, letter = ''): void {
    if (lifetime.signal.aborted) return
    clearTimeout(timer)
    notice = `${t(key)} ${letter}`.trim()
    timer = setTimeout(() => { notice = undefined; publish() }, 8000)
    publish()
  }

  function open(view: BookmarkViewport | undefined, selected?: string, target?: Element, chosen?: BookmarkPosition): void {
    const opener = document.activeElement
    const visit = chosen ? { position: chosen, ratio: chosen.ratio ?? 0.5 } : view && capture(view, nav.router, target)
    manager = { visit, opener, selected, baseline: repository.getSnapshot() }
    publish()
    refreshStatus()
  }

  function close(): void {
    const opener = manager?.opener
    manager = undefined
    publish()
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
  }

  function refreshStatus(): void {
    validating?.abort()
    const request = new AbortController()
    validating = request
    const mounted = new Set(views.bookmarkViewports().map(v => v.sessionId))
    const positions = repository.getSnapshot().map(m => m.position).filter(p => manager || mounted.has(p.sessionId))
    if (manager) positions.push(...history.back.map(v => v.position))
    let next = 0
    const worker = async () => {
      while (!request.signal.aborted && next < positions.length) {
        const p = positions[next++]
        if (!p) break
        const result = await nav.check(p, request.signal).catch(() => 'unavailable' as const)
        if (validating !== request || lifetime.signal.aborted) return
        status.set(p, result)
        schedule()
      }
    }
    for (let n = 0; n < 3; n++) void worker()
  }

  function schedule(): void {
    if (frame || lifetime.signal.aborted) return
    frame = requestAnimationFrame(() => { frame = 0; publish() })
  }

  function updateViews(): void {
    const list = views.bookmarkViewports()
    if (cursor.view && !list.includes(cursor.view)) { cursor.cancel(false); keys?.cancel() }
    for (const [v, layer] of markers) if (!list.includes(v)) { layer.dispose(); markers.delete(v) }
    for (const v of list) if (!markers.has(v)) {
      markers.set(v, mountMarkers(v.root, v.scrollport, (letter, _anchor, target?: Element) => {
        active = v
        open(v, letter ? slot(letter, v.sessionId) : undefined, target)
      }, t('add')))
    }
    watchPending()
    refreshStatus()
    schedule()
  }

  async function settle(): Promise<void> {
    if (saving || lifetime.signal.aborted) return
    const edits: { before: Bookmark; after: Bookmark }[] = []
    for (const m of repository.getSnapshot()) {
      if (!m.position.pending) continue
      const v = current(null, m.position.sessionId)
      if (!v) continue
      const position = settlePosition(v.root, m.position)
      if (position === 'invalid') { status.set(m.position, 'changed'); continue }
      if (position) edits.push({ before: m, after: { ...m, position } })
    }
    if (!edits.length) return
    await write(async () => {
      for (const edit of edits) if (await nav.check(edit.after.position, lifetime.signal) !== 'ok') return
      await repository.apply(edits)
    })
  }

  function watchPending(): void {
    pendingObserver?.disconnect()
    const pending = repository.getSnapshot().filter(m => m.position.pending)
    if (!pending.length) return
    pendingObserver = new MutationObserver(() => { void settle() })
    for (const v of views.bookmarkViewports()) if (pending.some(m => m.position.sessionId === v.sessionId)) {
      pendingObserver.observe(v.root, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-chat-reading-seq'] })
    }
    void settle()
  }

  async function write(operation: () => Promise<void>): Promise<void> {
    if (saving) return
    saving = true
    publish()
    try {
      await operation()
      if (manager) manager.baseline = repository.getSnapshot()
    }
    catch (error) { notify(error instanceof HarnessError && error.code === 'BOOKMARK_CONFLICT' ? 'conflict' : 'failed') }
    finally { saving = false; publish() }
  }

  async function edit(action: BookmarkAction, mark?: Bookmark, chosen?: BookmarkPosition): Promise<void> {
    if (action.type === 'undo') { await repository.undo(); notify('undone'); return }
    if (action.type === 'delete') {
      if (!mark) {  notify('empty'); return }
      await repository.apply([{ before: mark, after: null }])
      notify('removed', mark.letter)
      return
    }
    const letter = action.letter ?? mark?.letter
    if (!letter || !/^[a-zA-Z]$/u.test(letter)) {  notify('invalid'); return }
    const position = chosen ?? (action.type === 'set' || action.type === 'move' ? origin(null, action.sessionId)?.position : mark?.position)
    if (!position) {  notify('choose'); return }
    const marks = manager?.baseline ?? repository.getSnapshot()
    const old = mark ?? marks.find(m => idOf(m) === slot(letter, position.sessionId))
    if (action.type === 'set' || action.type === 'move') {
      const result = await nav.check(position, lifetime.signal)
      if (result !== 'ok' && result !== 'pending') {  notify(result); return }
      if (old && old.position.sessionId === position.sessionId && compare(old.position, position) === 0
        && old.position.fingerprint === position.fingerprint && old.position.ratio === position.ratio) {
        notify('saved', letter)
        return
      }
    }
    const note = action.type === 'note' ? action.note?.trim() : old?.note
    const after: Bookmark = { position, letter, updatedAt: Date.now(), ...(note && { note }) }
    if (lifetime.signal.aborted) return
    await repository.apply(changeSet(marks, old, after))
    const view = current(null, position.sessionId)
    if (view && !cursor.view && (action.type === 'set' || action.type === 'move')) cursor.remember(view, position)
    if (manager) manager.selected = idOf(after)
    notify(old ? 'moved' : 'saved', letter)
  }

  async function travel(action: BookmarkAction, mark?: Bookmark): Promise<void> {
    const from = origin(null, action.sessionId)
    if (!from && (action.type === 'previous' || action.type === 'next')) { notify('choose'); return }
    const type = action.type
    const stack = type === 'back' ? history.back : undefined
    const trail = type === 'forward' ? history.forward : stack
    const candidates: Visit[] = []
    if (trail) candidates.push(...[...trail].reverse())
    else if (from && (type === 'previous' || type === 'next')) {
      candidates.push(...adjacent(repository.getSnapshot(), from.position, type === 'next' ? 1 : -1).map(position => ({ position, ratio: position.ratio ?? 0.25 })))
    } else if (type === 'return' && history.previous) candidates.push(history.previous)
    else if (type === 'history' && action.id) {
      const entry = visits.get(action.id)
      if (entry) candidates.push(entry)
    }
    else if (mark) candidates.push({ position: mark.position, ratio: mark.position.ratio ?? 0.25 })
    if (!candidates.length) {  notify(type === 'jump' ? 'empty' : 'end'); return }
    navigation?.abort()
    const request = new AbortController()
    navigation = request
    departure = from
    const deadline = AbortSignal.timeout(20000)
    const signal = AbortSignal.any([request.signal, deadline])
    const previousFocus = document.activeElement
    const progress = { moved: false, arrived: false }
    publish()
    try {
      if (type === 'restore' && mark) {
        const result = await nav.router.restore(mark.position.sessionId, signal)
        if (result !== 'ok') { if (result !== 'cancelled') notify(result); return }
      }
      for (const to of candidates) {
        if (signal.aborted) break
        const result = await nav.jump(to, signal, (view) => {
          progress.arrived = true
          status.set(to.position, to.position.pending ? 'pending' : 'ok')
          active = view
          manager = undefined
          cursor.remember(view, to.position)
          if (from) history.record(from, to, trail)
          notice = undefined
          publish()
        }, (view) => { progress.moved = view.sessionId === from?.position.sessionId && view.variant === from.position.variant })
        if (result === 'ok') return
        if (result === 'cancelled') break
        if (result === 'draft') {  notify(result); return }
        status.set(to.position, result)
        if (!trail && type !== 'previous' && type !== 'next') {  notify(result); return }
      }
      if (!request.signal.aborted) notify(signal.aborted ? 'unavailable' : 'end')
    } catch {
      if (!request.signal.aborted) notify('unavailable')
    } finally {
      if (navigation === request && !progress.arrived && !request.signal.aborted) {
        if (progress.moved && from) {
          const recovery = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
          await nav.jump(from, recovery, (v) => { active = v }).catch(() => 'unavailable')
        }
        if (navigation === request && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
          previousFocus.focus({ preventScroll: true })
        }
      }
      if (navigation === request) { navigation = undefined; departure = undefined; publish() }
    }
  }

  function dispatch(action: BookmarkAction): void {
    const mark = repository.getSnapshot().find(m => idOf(m) === action.id)
    if (manager && action.id && ['rename', 'note', 'move', 'delete'].includes(action.type)
      && manager.baseline.find(m => idOf(m) === action.id) !== mark) {
      notify('conflict')
      return
    }
    switch (action.type) {
      case 'open': open(current(null, action.sessionId)); break
      case 'close': navigation?.abort(); close(); break
      case 'markers':
        showMarkers = !showMarkers
        try { localStorage.setItem(markerPreference, String(showMarkers)) } catch (_error) { /* Device storage may be disabled. */ }
        publish(); break
      case 'retry': void repository.refresh().then(refreshStatus).catch(() => { notify('unavailable') }); break
      case 'set': case 'delete': case 'undo': case 'move': case 'rename': case 'note':
        void write(() => edit(action, mark)); break
      default: void travel(action, mark)
    }
  }

  function command(sequence: string, element: Element | null): void {
    active = current(element)
    const sessionId = departure?.position.sessionId ?? active?.sessionId
    if (!sessionId) {  notify('choose'); return }
    if (sequence === 'm?') { open(active, undefined, undefined, cursor.take()); return }
    if (sequence === "''") {  dispatch({ type: 'return' }); return }
    if (sequence === '[m' || sequence === ']m') {  dispatch({ type: sequence === '[m' ? 'previous' : 'next' }); return }
    const letter = sequence.slice(-1)
    if (sequence.startsWith('m') && prefix === 'm') {
      const position = cursor.take()
      if (!position || position.sessionId !== sessionId) { notify('choose'); return }
      void write(() => edit({ type: 'set', letter, sessionId }, undefined, position))
      return
    }
    if (sequence.startsWith('m')) { dispatch({ type: 'set', letter, sessionId }); return }
    dispatch({ type: sequence.startsWith('d') ? 'delete' : 'jump', id: slot(letter, sessionId) })
  }

  ctx.effect(() => {
    try { showMarkers = localStorage.getItem(markerPreference) !== 'false' } catch (_error) { /* Session-only preference. */ }
    const input = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element) || target.closest('[data-bookmark-ui]')) return
      if (cursor.view && event.type !== 'focusin') keys?.cancel()
      if (event.type !== 'focusin') navigation?.abort()
      const view = containing(views, target)
      if (view && active !== view) { active = view; schedule() }
    }
    for (const name of ['wheel', 'pointerdown', 'touchstart', 'focusin']) {
      document.addEventListener(name, input, { capture: true, signal: lifetime.signal, passive: true })
    }
    document.addEventListener('dsh:chat-search-landed', (event) => {
      if (!(event.target instanceof Element)) return
      const view = containing(views, event.target)
      if (!view) return
      const hit = capture(view, nav.router, event.target)
      if (hit) cursor.remember(view, hit.position, false)
    }, { signal: lifetime.signal })
    const off = [views.subscribeBookmarkViewports(updateViews), repository.subscribe(() => {
      watchPending(); schedule(); refreshStatus()
    }), ctx.workspaces.list.subscribe(schedule), ctx.sessions.list.subscribe(schedule), ctx.locale.subscribe(schedule)]
    updateViews()
    refreshStatus()
    return () => {
      lifetime.abort(); navigation?.abort(); validating?.abort(); pendingObserver?.disconnect()
      cursor.dispose()
      clearTimeout(timer); cancelAnimationFrame(frame)
      for (const stop of off) stop()
      for (const layer of markers.values()) layer.dispose()
      return repository.dispose()
    }
  }, 'chat: bookmark navigation')
  ctx.effect(() => {
    keys = installBookmarkKeys(ctx, {
      label: () => t('sequence'), enabled: target => !manager && !!current(target), run: command,
      move: (direction) => { cursor.move(direction) },
      hint: (value, target) => {
        if (value === 'm') {
          navigation?.abort()
          notice = undefined
          active = current(target)
          const initial = active && capture(active, nav.router)
          if (active && initial) cursor.start(active, initial.position)
        } else cursor.cancel()
        prefix = value ?? undefined
        publish()
      },
    })
    return keys
  }, 'chat: bookmark keys')
  registerBookmarkUI(ctx, { getSnapshot: () => state.getSnapshot(), subscribe: fn => state.subscribe(fn), dispatch })
}
