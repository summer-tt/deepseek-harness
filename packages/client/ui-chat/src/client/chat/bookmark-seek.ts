/** Resolve bookmarks through the same flow, history assembler and disclosure owners as Chat. */
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { BookmarkPosition } from '../../bookmark-types.ts'
import type { BookmarkViewport, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { PAGE_LENGTH, scrollport } from './history-position.ts'
import { createHistoryRegion, type HistoryRegion } from './history-region.ts'
import type { ChatReadingWindow } from './use-chat-navigation.ts'
import { VIRTUAL_FLOW, VIRTUAL_SCROLL, type VirtualColumn } from './virtual-flow.ts'

/** One currently displayed detached location. */
export interface HistoryMount {
  readonly window: ChatReadingWindow
  readonly region: HistoryRegion
  /** Bookmarks have their own exact reveal, including when no Turn row is visible yet. */
  readonly bookmark?: boolean
}

interface SeekState extends Pick<ChatViewSlotProps, 'readRange' | 'createHistoryAssembler' | 'loadThrough'> {
  readonly nodes: ChatNodeStore
  readonly firstSeq: number | null
  readonly canLoad: boolean
  readonly current: HistoryMount | undefined
  readonly holds: NonNullable<ChatViewSlotProps['holdsHistoryAuthority']>
  readonly cancelRestoration: () => void
  readonly pause: () => void
  readonly following: boolean
  readonly resume: () => void
  readonly show: (page: HistoryMount | undefined) => void
}

function keyOf(position: BookmarkPosition) {
  return position.part === 'reasoning' ? JSON.stringify([position.key, 'reasoning']) : position.key
}

function matches(nodes: ChatNodeStore | undefined, position: BookmarkPosition) {
  const node = nodes?.get(position.key)
  if (!node || node.visibility === 'hidden') return false
  if (position.pending) return node.anchorSeq === position.seq
  return (node.readingSeq === undefined ? node.anchorSeq : node.readingSeq) === position.seq
}

/**
 * Read a page around the event, even when its Turn exceeds one page.
 * @param state - Committed Chat readers and binding checks.
 * @param position - Already authorized bookmark.
 * @param signal - Navigation lifetime.
 * @returns A renderable detached region or undefined if the page cannot establish identity.
 */
async function bookmarkPage(state: Pick<SeekState, 'readRange' | 'createHistoryAssembler' | 'holds'>,
  position: BookmarkPosition, signal: AbortSignal): Promise<HistoryMount | undefined> {
  const { readRange, createHistoryAssembler, holds } = state
  const cancelled = () => signal.aborted
  if (!readRange || !createHistoryAssembler || cancelled()) return
  const { seq, turnSeq } = position
  const start = turnSeq !== undefined && turnSeq <= seq && seq - turnSeq < PAGE_LENGTH
    ? turnSeq : Math.max(0, seq - PAGE_LENGTH / 2)
  const page = await readRange(start, start + PAGE_LENGTH, false)
  if (cancelled() || !page || !holds(page.authority) || !page.entries.some(entry => entry.event.seq === seq)) return
  const region = createHistoryRegion(createHistoryAssembler())
  region.replace(page.entries, page.startSeq)
  let window = page
  // A clipped result can lack its owning call. Double each retry's prefix to avoid
  // repeatedly assembling the whole Turn for every individual page.
  let batch = 1
  while (turnSeq !== undefined && window.startSeq > turnSeq) {
    const nodes = region.getSnapshot()?.nodes
    const location = nodes?.get(position.key)?.location
    if (matches(nodes, position) && (location?.kind === 'turn' || location?.kind === 'step')) break
    let end = window.startSeq
    const prefix = []
    for (let i = 0; i < batch && end > turnSeq; i++) {
      const from = Math.max(turnSeq, end - PAGE_LENGTH)
      const prior = await readRange(from, end, false)
      if (cancelled() || !prior || prior.startSeq !== from || prior.endSeq !== end
        || prior.historyVersion !== page.historyVersion || !holds(prior.authority) || !holds(page.authority)) return
      prefix.push(prior.entries)
      end = from
    }
    window = { ...window, startSeq: end, entries: [...prefix.reverse().flat(), ...window.entries] }
    region.replace(window.entries, end)
    batch *= 2
  }
  const nodes = region.getSnapshot()?.nodes
  if (!matches(nodes, position)) return
  const location = nodes?.get(position.key)?.location
  const turn = location?.kind === 'turn' || location?.kind === 'step' ? location.turn.turn : undefined
  return { region, bookmark: true, window: { ...window, ...(turn === undefined ? {} : { anchorTurn: turn }),
    position: { seq, anchorKey: keyOf(position), scrollTop: 0, anchorTop: 0 } } }
}

interface ViewRefs {
  readonly frame: RefObject<HTMLElement | null>
  readonly live: RefObject<HTMLElement | null>
  readonly history: RefObject<HTMLElement | null>
}

function mountRow(column: VirtualColumn, position: BookmarkPosition, signal: AbortSignal,
  bindingId: string, historyEpoch: number): Promise<HTMLElement | null> {
  const flow = column[VIRTUAL_FLOW]
  if (!flow || signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const end = () => { resolve(null) }
    signal.addEventListener('abort', end, { once: true })
    const key = keyOf(position)
    const target = { key: position.key, sessionId: position.sessionId, bindingId, historyEpoch, signal }
    const ready = (row: HTMLElement) => {
      signal.removeEventListener('abort', end)
      resolve(row)
    }
    flushSync(() => {
      if (flow.reveal(key, ready, target, end) === undefined) end()
    })
  })
}

async function seekRow(read: () => SeekState, refs: ViewRefs, position: BookmarkPosition,
  signal: AbortSignal, bindingId: string, historyEpoch: number): Promise<HTMLElement | null> {
  const cancelled = () => signal.aborted
  const state = read()
  let target = state.current
  if (!matches(target?.region.getSnapshot()?.nodes, position)) {
    target = undefined
    if (!matches(state.nodes, position)) {
      if (!state.canLoad || position.pending) return null
      if (state.firstSeq !== null && position.seq >= state.firstSeq
        && (position.turnSeq === undefined || position.turnSeq >= state.firstSeq || state.nodes.get(position.key))) return null
      // Cancel automatic reading-position restoration before yielding to history I/O.
      // Otherwise it can install its own region and invalidate this explicit jump.
      state.cancelRestoration()
      if (state.readRange) {
        target = await bookmarkPage(state, position, signal)
        if (!target) return null
      } else {
        await state.loadThrough(SessionSeq(position.seq))
        if (cancelled()) return null
        // Like a Turn jump, give the newly published history window a commit before resolving its row.
        if (!matches(read().nodes, position) && typeof requestAnimationFrame === 'function') {
          await new Promise<void>((resolve) => {
            const frame = requestAnimationFrame(() => { resolve() })
            signal.addEventListener('abort', () => { cancelAnimationFrame(frame); resolve() }, { once: true })
          })
        }
      }
    }
  }
  if (cancelled() || read().current !== state.current) return null
  if (target ? !state.holds(target.window.authority) : !matches(read().nodes, position)) return null
  flushSync(() => {
    state.pause()
    state.show(target)
  })
  if (cancelled() || read().current !== target) return null
  const column: VirtualColumn | undefined | null = target ? refs.history.current?.querySelector<HTMLElement>(':scope > div')
    : refs.live.current?.querySelector<HTMLElement>('[data-chat-flow]')
  if (!(column instanceof HTMLElement)) return null
  const row = await mountRow(column, position, signal, bindingId, historyEpoch)
  if (!row?.isConnected || cancelled() || read().current !== target) return null
  if (target && !state.holds(target.window.authority)) return null
  if (!matches(target ? target.region.getSnapshot()?.nodes : read().nodes, position)) return null
  if (position.disclosures?.length) {
    const turn = row.dataset.chatDisclosureTurn
    const owner = turn === undefined ? 'standalone' : Number(turn)
    const prefix = JSON.stringify(position.key) + '/'
    flushSync(() => {
      for (const key of position.disclosures ?? []) column[VIRTUAL_FLOW]?.setDisclosureOpen?.(owner, prefix + key, true)
    })
  }
  if (!column.contains(row) || cancelled() || row.closest('[hidden]')) return null
  // Place the mounted range before the caller awaits its final permission check.
  if (target && refs.history.current) {
    const port = scrollport(refs.history.current)
    port.scrollTop += row.getBoundingClientRect().top - port.getBoundingClientRect().top - 24
  } else column[VIRTUAL_SCROLL]?.found(row)
  return row
}

interface ViewIdentity extends ViewRefs {
  readonly register: ChatViewSlotProps['registerBookmarkViewport']
  readonly sessionId: BookmarkViewport['sessionId']
  readonly variant: BookmarkViewport['variant']
  readonly bindingId: string | undefined
  readonly historyEpoch: number | undefined
  readonly revision: number | undefined
}

/**
 * Publish one occurrence for its authorized lifetime, independent of streaming renders.
 * @param identity - Committed Session identity and DOM references.
 * @param state - Current live and detached readers.
 */
export function useBookmarkSeek(identity: ViewIdentity, state: SeekState): void {
  const latest = useRef(state)
  useLayoutEffect(() => { latest.current = state })
  const { register, sessionId, variant, bindingId, historyEpoch, revision, frame, live, history } = identity
  useLayoutEffect(() => {
    const root = frame.current
    const list = live.current
    if (!register || !root || !list || bindingId === undefined || historyEpoch === undefined) return
    const refs = { frame, live, history }
    let active: AbortController | undefined
    let disposed = false
    const unregister = register({
      sessionId, variant, root,
      get scrollport() { return scrollport(history.current ?? list) },
      pauseForBookmark() {
        const follow = latest.current.following && !history.current
        latest.current.pause()
        return () => {
          if (!disposed && follow && !history.current) latest.current.resume()
        }
      },
      async seek(position, external) {
        if (disposed || !root.isConnected || position.sessionId !== sessionId || external.aborted) return null
        active?.abort()
        const request = new AbortController()
        active = request
        const signal = AbortSignal.any([request.signal, external])
        const cancel = () => { request.abort() }
        const port = scrollport(history.current ?? list)
        for (const type of ['wheel', 'touchstart', 'pointerdown']) port.addEventListener(type, cancel, { passive: true, signal })
        try {
          const aborted = new Promise<null>((resolve) => {
            signal.addEventListener('abort', () => { resolve(null) }, { once: true })
          })
          const result = seekRow(() => latest.current, refs, position, signal, bindingId, historyEpoch)
          return await Promise.race([result, aborted])
        } catch (_error) {
          // A disconnected reader cannot authorize a landing. The caller restores the source view.
          return null
        } finally {
          request.abort()
          if (active === request) active = undefined
        }
      },
    })
    return () => {
      disposed = true
      active?.abort()
      unregister()
    }
  }, [register, sessionId, variant, bindingId, historyEpoch, revision, frame, live, history])
}
