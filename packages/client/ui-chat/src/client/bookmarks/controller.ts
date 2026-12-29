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
import { readExcerpt } from './excerpt.ts'
import { settlePosition } from './position.ts'
import { createBookmarkRepository } from './repository.ts'
import { registerBookmarkUI } from './ui/index.ts'
import type { ExcerptFill } from './repository.ts'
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
  let backfilling = false
  const backfillAttempted = new Map<string, string>()
  let frame = 0
  let pendingObserver: MutationObserver | undefined
  let excerptObserver: MutationObserver | undefined
  let observedRoots: readonly HTMLElement[] = []
  let mountDebounce: ReturnType<typeof setTimeout> | undefined
  let excerptFrame = 0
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

  function row(id: string, p: BookmarkPosition, letter: string, note?: string, excerpt?: string): BookmarkRow {
    const access = nav.router.status(p.sessionId)
    const verified = access === 'ok' ? status.get(p) : undefined
    const code: BookmarkStatus = access !== 'ok' ? access : verified ?? 'pending'
    const hidden = code === 'denied' || code === 'unavailable' || code === 'missing'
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
    const view = code === 'ok' ? current(null, p.sessionId) : undefined
    let preview: string | undefined
    if (code === 'ok') {
      preview = excerpt
      if (preview === undefined && view) preview = readExcerpt(view.root, p)
    }
    const label = code === 'ok' || (code === 'pending' && !p.pending) ? undefined : t(code)
    return {
      id, letter, sessionId: p.sessionId, title: summary?.displayTitle ?? letter, code,
      ...(path.length && { path: path.join(' › ') }), ...(preview !== undefined && preview !== '' && { preview }),
      ...(!hidden && note && { note }), ...(label && { status: label }),
      restore: code === 'ancestor' || code === 'archived',
    }
  }

  function publish(): void {
    if (lifetime.signal.aborted) return
    const sessionId = manager?.visit?.position.sessionId ?? departure?.position.sessionId ?? current()?.sessionId
    const marks = [...repository.getSnapshot()].sort((a, b) => compare(a.position, b.position))
    const rows = marks.map((m, order) => ({ ...row(idOf(m), m.position, m.letter, m.note, m.excerpt), order }))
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
    // Keep the in-flight validation pass running for currently mounted Sessions so opening and immediately
    // pressing Esc (`m?` then Esc) never discards a nearly finished check.
    schedule()
    scheduleBackfillMountWatch()
  }

  function mountedSessionIds(): Set<string> {
    return new Set(views.bookmarkViewports().filter(visible).map(v => v.sessionId))
  }

  function refreshStatus(force = true, backfillAfter = true): void {
    validating?.abort()
    const request = new AbortController()
    validating = request
    const mounted = mountedSessionIds()
    const positions = repository.getSnapshot().map(m => m.position).filter(p => manager || mounted.has(p.sessionId))
    if (manager) positions.push(...history.back.map(v => v.position))
    // A forced refresh (`retry` or a new manager open) revokes cached confirmations until each position is
    // re-verified; an unforced sync (e.g. after a background fill) preserves already confirmed results.
    if (force) for (const p of positions) status.delete(p)
    const pendingPositions = force ? positions : positions.filter(p => status.get(p) !== 'ok')
    publish()
    let next = 0
    const worker = async () => {
      while (!request.signal.aborted && next < pendingPositions.length) {
        const p = pendingPositions[next++]
        if (!p) break
        // When the manager was closed meanwhile, only finish checks for Sessions still mounted in this window.
        if (!manager && !mountedSessionIds().has(p.sessionId)) continue
        const result = await nav.check(p, request.signal).catch(() => 'unavailable' as const)
        if (validating !== request || lifetime.signal.aborted) return
        status.set(p, result)
        schedule()
      }
    }
    const workers = Array.from({ length: 3 }, () => worker())
    void Promise.all(workers).then(() => {
      if (backfillAfter && validating === request && !request.signal.aborted) void backfillMountedExcerpts(request.signal)
      else if (!lifetime.signal.aborted) scheduleBackfillMountWatch()
    })
  }

  function attemptToken(m: Bookmark): string {
    const p = m.position
    return `${m.updatedAt}:${p.seq}:${p.key}:${p.offset}:${p.fingerprint}`
  }

  /** Locally check (without any network call) whether a bookmark's row is mounted and readable in this window. */
  function localExcerptOf(m: Bookmark): string | undefined {
    if (m.excerpt !== undefined || m.position.pending) return undefined
    const p = m.position
    if (nav.router.status(p.sessionId) !== 'ok') return undefined
    const view = views.bookmarkViewports().find(v => v.sessionId === p.sessionId && v.variant === p.variant && visible(v))
    if (!view) return undefined
    const excerpt = readExcerpt(view.root, p)
    return excerpt ? excerpt : undefined
  }

  // Only watch mounted DOM when an eligible Session is already visible and still has a missing, unattempted excerpt.
  function scheduleBackfillMountWatch(): void {
    if (lifetime.signal.aborted || excerptFrame) return
    excerptFrame = requestAnimationFrame(() => {
      excerptFrame = 0
      if (lifetime.signal.aborted) return
      syncMountObserver()
      const round = validating?.signal
      void backfillMountedExcerpts(round ? AbortSignal.any([lifetime.signal, round]) : lifetime.signal)
    })
  }

  function syncMountObserver(): void {
    const nextRoots = computeEligibleRoots()
    if (excerptObserver && nextRoots.length === observedRoots.length && nextRoots.every((r, i) => r === observedRoots[i])) return
    excerptObserver?.disconnect()
    excerptObserver = undefined
    observedRoots = nextRoots
    if (!nextRoots.length || lifetime.signal.aborted) return
    excerptObserver = new MutationObserver((records) => {
      if (lifetime.signal.aborted) return
      // Ignore mutations confined to the bookmark overlay layer (it is appended inside view.root).
      const external = records.some((record) => {
        const target = record.target
        return !(target instanceof Element && (target.closest('[data-bookmark-layer]') !== null || target.hasAttribute('data-bookmark-layer')))
      })
      // Coalesce bursts (streaming text / layout) so rejected guards never spin a per-frame retry loop.
      if (external) {
        clearTimeout(mountDebounce)
        mountDebounce = setTimeout(() => { mountDebounce = undefined; scheduleBackfillMountWatch() }, 120)
      }
    })
    for (const root of nextRoots) {
      excerptObserver.observe(root, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['data-chat-reading-seq', 'data-chat-anchor-seq', 'hidden', 'open'],
      })
    }
  }

  function computeEligibleRoots(): HTMLElement[] {
    const eligible = repository.getSnapshot().filter(m =>
      m.excerpt === undefined && !m.position.pending
      && backfillAttempted.get(idOf(m)) !== attemptToken(m)
      && nav.router.status(m.position.sessionId) === 'ok')
    const roots = new Set<HTMLElement>()
    for (const m of eligible) {
      const view = views.bookmarkViewports().find(v =>
        v.sessionId === m.position.sessionId && v.variant === m.position.variant && visible(v))
      if (view) roots.add(view.root)
    }
    return [...roots]
  }

  // Fill a missing excerpt only when the row is ALREADY mounted locally and the bookmark is authorized.
  // Empty local reads never consume an attempt token (so a later scroll-mount can still fill), and only
  // locally mounted rows trigger an authoritative `nav.check`.
  async function backfillMountedExcerpts(signal: AbortSignal): Promise<void> {
    // Read mutable closure state through a function so checks after `await` are not narrowed away by the compiler.
    const yieldToUser = (): boolean => manager !== undefined || saving || signal.aborted
      || lifetime.signal.aborted
    if (backfilling || yieldToUser()) return
    backfilling = true
    try {
      const candidates: { mark: Bookmark; excerpt: string; key: string; token: string }[] = []
      const rejectedTokens = new Map<string, string>()
      for (const m of repository.getSnapshot()) {
        if (m.excerpt !== undefined || m.position.pending || yieldToUser()) continue
        const p = m.position
        const key = idOf(m)
        const token = attemptToken(m)
        if (backfillAttempted.get(key) === token) continue
        if (nav.router.status(p.sessionId) !== 'ok') continue
        // Local check FIRST: never issue a remote validation for a row that is not mounted here.
        if (!localExcerptOf(m)) continue
        const checked = await nav.check(p, signal)
        // Consume the token only when the authority positively rejected the target (not on cancellation);
        // a revoked/rewound target must not be re-checked on every DOM mutation, while cancelled work retries.
        if (checked !== 'ok') {
          if (!signal.aborted && !lifetime.signal.aborted) rejectedTokens.set(key, token)
          continue
        }
        if (yieldToUser()) continue
        const view = views.bookmarkViewports().find(v => v.sessionId === p.sessionId && v.variant === p.variant && visible(v))
        if (!view) continue
        // Re-check local readability after the async authority check in case the row unmounted meanwhile.
        const excerpt = readExcerpt(view.root, p)
        if (excerpt) {
          candidates.push({ mark: m, excerpt, key, token })
        }
      }
      for (const [key, token] of rejectedTokens) backfillAttempted.set(key, token)
      syncMountObserver()
      if (!candidates.length || yieldToUser()) return
      // Re-validate every candidate AFTER the collection loop so a permission revoked while awaiting a later
      // candidate's check cannot be written. Cancellation/unmount consumes no token.
      const confirmed: ExcerptFill[] = []
      const confirmedTokens = new Map<string, string>()
      for (const item of candidates) {
        const p = item.mark.position
        if (yieldToUser()) {
          return
        }
        const result = await nav.check(p, signal)
        if (yieldToUser()) {
          return
        }
        if (result !== 'ok' || nav.router.status(p.sessionId) !== 'ok' || !localExcerptOf(item.mark)) continue
        confirmed.push({ mark: item.mark, excerpt: item.excerpt })
        confirmedTokens.set(item.key, item.token)
      }
      syncMountObserver()
      if (!confirmed.length || yieldToUser()) return
      // Consume tokens ONLY inside the write queue's guard (immediately before the edit RPC is actually allowed).
      // If the guard rejects (aborted, unmounted, or text changed since capture), no token is recorded and a
      // later mount/mutation can retry. Compare exact excerpt text, not mere non-emptiness.
      const stillAuthorized = (): boolean => {
        const ok = !signal.aborted && !lifetime.signal.aborted && !manager
          && confirmed.every(item => nav.router.status(item.mark.position.sessionId) === 'ok'
            && localExcerptOf(item.mark) === item.excerpt)
        if (ok) for (const [key, token] of confirmedTokens) backfillAttempted.set(key, token)
        return ok
      }
      await repository.fillExcerpts(confirmed, stillAuthorized)
      syncMountObserver()
    } catch (error) {
      // Cancellation and expected conflicts/availability failures are benign. Log only a fixed diagnostic
      // label for unexpected failures: never pass `error`, excerpt text, or session identifiers to logs.
      if (yieldToUser() || (error instanceof DOMException && error.name === 'AbortError')) return
      if (error instanceof HarnessError && (error.code === 'BOOKMARK_CONFLICT' || error.code === 'BOOKMARK_UNAVAILABLE')) return
      ctx.logger.warn('Bookmark excerpt backfill failed')
    } finally {
      backfilling = false
    }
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
    syncMountObserver()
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
      if (position) {
        const excerpt = readExcerpt(v.root, position)
        edits.push({ before: m, after: { ...m, position, ...(excerpt !== undefined && excerpt !== '' ? { excerpt } : {}) } })
      }
    }
    if (!edits.length) return
    await write(async () => {
      for (const edit of edits) {
        if (await nav.check(edit.after.position, lifetime.signal) !== 'ok') return
        status.set(edit.after.position, 'ok')
      }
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

  function captureExcerpt(position: BookmarkPosition): string | undefined {
    const v = current(null, position.sessionId)
    const excerpt = v ? readExcerpt(v.root, position) : undefined
    return excerpt !== undefined && excerpt !== '' ? excerpt : undefined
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
    const repositions = action.type === 'set' || action.type === 'move'
    if (repositions) {
      const result = await nav.check(position, lifetime.signal)
      if (result !== 'ok' && result !== 'pending') {  notify(result); return }
      status.set(position, result)
      if (old && old.position.sessionId === position.sessionId && compare(old.position, position) === 0
        && old.position.fingerprint === position.fingerprint && old.position.ratio === position.ratio) {
        const excerpt = position.pending ? old.excerpt : captureExcerpt(position)
        if (excerpt !== undefined && excerpt !== old.excerpt) {
          await repository.apply([{ before: old, after: { ...old, excerpt, updatedAt: Date.now() } }])
        }
        notify('saved', letter)
        return
      }
    }
    const note = action.type === 'note' ? action.note?.trim() : old?.note
    const excerpt = repositions ? captureExcerpt(position) : old?.excerpt
    const after: Bookmark = { position, letter, updatedAt: Date.now(), ...(note && { note }), ...(excerpt && { excerpt }) }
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
      case 'retry': void repository.refresh().then(() => { refreshStatus() }).catch(() => { notify('unavailable') }); break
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
    // Re-evaluate route access when any bookmark's session grant changes, even without a Session list update.
    const accessSources = new Map<BookmarkPosition['sessionId'], () => void>()
    const syncAccessWatch = (): void => {
      const sessionIds = new Set<BookmarkPosition['sessionId']>(repository.getSnapshot().map(m => m.position.sessionId))
      for (const [id, off] of accessSources) if (!sessionIds.has(id)) { off(); accessSources.delete(id) }
      for (const sessionId of sessionIds) {
        if (accessSources.has(sessionId)) continue
        const source = ctx.get('remoteAccess')?.source('session', sessionId, 'session/follow')
        if (source) accessSources.set(sessionId, source.subscribe(() => { refreshStatus(); publish() }))
      }
    }
    syncAccessWatch()
    const off = [views.subscribeBookmarkViewports(updateViews), repository.subscribe(() => {
      syncAccessWatch(); watchPending(); schedule(); refreshStatus(false, false)
    }), ctx.workspaces.list.subscribe(schedule), ctx.sessions.list.subscribe(() => { schedule(); publish() }),
    ctx.locale.subscribe(schedule)]
    updateViews()
    refreshStatus()
    return () => {
      lifetime.abort(); navigation?.abort(); validating?.abort(); pendingObserver?.disconnect()
      excerptObserver?.disconnect(); cancelAnimationFrame(excerptFrame); clearTimeout(mountDebounce)
      cursor.dispose()
      clearTimeout(timer); cancelAnimationFrame(frame)
      for (const stop of off) stop()
      for (const offSource of accessSources.values()) offSource()
      accessSources.clear()
      for (const layer of markers.values()) layer.dispose()
      return repository.dispose()
    }
  }, 'chat: bookmark navigation')
  ctx.effect(() => {
    keys = installBookmarkKeys(ctx, {
      label: () => t('sequence'), openLabel: () => t('search'), enabled: target => !manager && !!current(target), run: command,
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
