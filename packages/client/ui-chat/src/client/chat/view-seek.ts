/** Place one requested row through the same flow, history assembler and disclosure owners as Chat. */
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { ChatConversationViewNode } from '../contract/chat-nodes.ts'
import type { ChatNavigationTarget, ChatViewSlotProps, ChatViewport } from '../contract/slots.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { PAGE_LENGTH, scrollport } from './history-position.ts'
import { createHistoryRegion, type HistoryRegion } from './history-region.ts'
import { readChatNavigationSnapshot } from './navigation-snapshot.ts'
import type { ChatReadingWindow } from './use-chat-navigation.ts'
import { VIRTUAL_FLOW, VIRTUAL_SCROLL, type VirtualColumn } from './virtual-flow.ts'

/** One currently displayed detached location. */
export interface HistoryMount {
  readonly window: ChatReadingWindow
  readonly region: HistoryRegion
  /** An explicit row request owns its own exact reveal, including when no Turn row is visible yet. */
  readonly seeked?: boolean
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
  readonly historyFailed: boolean
  readonly historyControl: RefObject<HTMLElement | null>
}

/** The reading key one Node's row carries, distinguishing its reasoning part. */
function anchorKey(key: string, part: string | undefined): string {
  return part === 'reasoning' ? JSON.stringify([key, 'reasoning']) : key
}

/** The durable coordinate a request must equal: the settled row position, or the anchor while pending. */
function sequenceOf(node: ChatConversationViewNode, pending: boolean | undefined): number | null {
  if (pending) return node.anchorSeq
  return node.readingSeq === undefined ? node.anchorSeq : node.readingSeq
}

/**
 * Resolve the one Node a request names. A keyed request must match its own row; a keyless one must
 * match exactly one Node by anchor, so an ambiguous or absent target fails instead of landing on
 * similar text.
 * @param nodes - authorized node store of the live window or of a detached region.
 * @param target - requested identity.
 * @returns the exact Node, or undefined when it is absent, hidden or ambiguous.
 */
function resolve(nodes: ChatNodeStore | undefined, target: ChatNavigationTarget): ChatConversationViewNode | undefined {
  if (nodes === undefined) return undefined
  if (target.key !== undefined) {
    const node = nodes.get(target.key)
    if (node === undefined || node.visibility === 'hidden') return undefined
    return sequenceOf(node, target.pending) === target.seq ? node : undefined
  }
  let found: ChatConversationViewNode | undefined
  for (const node of nodes.values()) {
    if (node.visibility === 'hidden' || node.anchorSeq !== target.seq) continue
    if (found !== undefined) return undefined
    found = node
  }
  return found
}

/**
 * Reading keys one resolved Node may mount under. A keyed request keeps the one anchor its
 * position names; a keyless one may mount either part of the Node it resolved to, which is still
 * that same Node rather than another row with similar text.
 * @param node - the Node the request resolved to.
 * @param target - requested identity, whose explicit part selects one row.
 * @returns the keys to try in order.
 */
function anchorsOf(node: ChatConversationViewNode, target: ChatNavigationTarget): readonly string[] {
  const anchor = anchorKey(node.key, target.part)
  if (target.key !== undefined || target.part !== undefined) return [anchor]
  return [anchor, JSON.stringify([node.key, 'reasoning'])]
}

/**
 * Read a page around the event, even when its Turn exceeds one page.
 * @param state - Committed Chat readers and binding checks.
 * @param target - already authorized request.
 * @param signal - Navigation lifetime.
 * @returns A renderable detached region or undefined if the page cannot establish identity.
 */
async function targetPage(state: Pick<SeekState, 'readRange' | 'createHistoryAssembler' | 'holds'>,
  target: ChatNavigationTarget, signal: AbortSignal): Promise<HistoryMount | undefined> {
  const { readRange, createHistoryAssembler, holds } = state
  const cancelled = () => signal.aborted
  if (!readRange || !createHistoryAssembler || cancelled()) return
  const { seq, turnSeq } = target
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
    const node = resolve(region.getSnapshot()?.nodes, target)
    const location = node?.location
    if (node !== undefined && (location?.kind === 'turn' || location?.kind === 'step')) break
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
  const node = resolve(region.getSnapshot()?.nodes, target)
  if (node === undefined) return
  const location = node.location
  const turn = location.kind === 'turn' || location.kind === 'step' ? location.turn.turn : undefined
  return { region, seeked: true, window: { ...window, ...(turn === undefined ? {} : { anchorTurn: turn }),
    position: { seq, anchorKey: anchorKey(node.key, target.part), scrollTop: 0, anchorTop: 0 } } }
}

interface ViewRefs {
  readonly frame: RefObject<HTMLElement | null>
  readonly live: RefObject<HTMLElement | null>
  readonly history: RefObject<HTMLElement | null>
}

function mountRow(column: VirtualColumn, nodeKey: string, anchors: readonly string[], sessionId: SessionId,
  signal: AbortSignal, bindingId: string, historyEpoch: number): Promise<HTMLElement | null> {
  const flow = column[VIRTUAL_FLOW]
  if (!flow || signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const end = () => { resolve(null) }
    signal.addEventListener('abort', end, { once: true })
    const target = { key: nodeKey, sessionId, bindingId, historyEpoch, signal }
    const ready = (row: HTMLElement) => {
      signal.removeEventListener('abort', end)
      resolve(row)
    }
    flushSync(() => {
      // An anchor absent from this flow leaves no pending request, so trying the next one cannot cancel it.
      for (const anchor of anchors) {
        if (flow.reveal(anchor, ready, target, end) !== undefined) return
      }
      end()
    })
  })
}

/**
 * Confirm that the mounted row still belongs to the Node this request resolved to, that the view
 * still shows the same location, and that its history authority is still held.
 * @param read - reads the committed view state.
 * @param mount - detached location this request installed, if any.
 * @param row - row the flow mounted.
 * @param target - requested identity.
 * @returns the Node the row must belong to, or undefined when the landing is no longer authorized.
 */
function confirmed(read: () => SeekState, mount: HistoryMount | undefined, row: HTMLElement,
  target: ChatNavigationTarget): ChatConversationViewNode | undefined {
  const state = read()
  if (state.current !== mount) return undefined
  if (mount && !state.holds(mount.window.authority)) return undefined
  // Re-resolve against the store as it stands now: a keyless request whose unique Node changed
  // while the row was mounting must not accept the row it no longer names.
  const node = resolve(mount ? mount.region.getSnapshot()?.nodes : state.nodes, target)
  if (node === undefined || row.dataset.chatNodeKey !== node.key) return undefined
  return node
}

async function seekRow(read: () => SeekState, refs: ViewRefs, target: ChatNavigationTarget,
  signal: AbortSignal, bindingId: string, historyEpoch: number): Promise<HTMLElement | null> {
  const cancelled = () => signal.aborted
  const state = read()
  let mount = state.current
  if (resolve(mount?.region.getSnapshot()?.nodes, target) === undefined) {
    mount = undefined
    if (resolve(state.nodes, target) === undefined) {
      if (!state.canLoad || target.pending) return null
      const named = target.key === undefined ? undefined : state.nodes.get(target.key)
      if (state.firstSeq !== null && target.seq >= state.firstSeq
        && (target.turnSeq === undefined || target.turnSeq >= state.firstSeq || named)) return null
      // Cancel automatic reading-position restoration before yielding to history I/O.
      // Otherwise it can install its own region and invalidate this explicit jump.
      state.cancelRestoration()
      if (state.readRange) {
        mount = await targetPage(state, target, signal)
        if (!mount) return null
      } else {
        await state.loadThrough(SessionSeq(target.seq))
        if (cancelled()) return null
        // Like a Turn jump, give the newly published history window a commit before resolving its row.
        if (resolve(read().nodes, target) === undefined && typeof requestAnimationFrame === 'function') {
          await new Promise<void>((resolve) => {
            const frame = requestAnimationFrame(() => { resolve() })
            signal.addEventListener('abort', () => { cancelAnimationFrame(frame); resolve() }, { once: true })
          })
        }
      }
    }
  }
  if (cancelled() || read().current !== state.current) return null
  if (mount ? !state.holds(mount.window.authority) : resolve(read().nodes, target) === undefined) return null
  flushSync(() => {
    state.pause()
    state.show(mount)
  })
  if (cancelled() || read().current !== mount) return null
  const column: VirtualColumn | undefined | null = mount ? refs.history.current?.querySelector<HTMLElement>(':scope > div')
    : refs.live.current?.querySelector<HTMLElement>('[data-chat-flow]')
  if (!(column instanceof HTMLElement)) return null
  const node = resolve(mount ? mount.region.getSnapshot()?.nodes : read().nodes, target)
  if (node === undefined) return null
  const row = await mountRow(column, node.key, anchorsOf(node, target), target.sessionId, signal, bindingId, historyEpoch)
  if (!row?.isConnected || cancelled()) return null
  const landed = confirmed(read, mount, row, target)
  if (landed === undefined) return null
  if (target.disclosures?.length) {
    const turn = row.dataset.chatDisclosureTurn
    const owner = turn === undefined ? 'standalone' : Number(turn)
    const prefix = JSON.stringify(landed.key) + '/'
    flushSync(() => {
      for (const key of target.disclosures ?? []) column[VIRTUAL_FLOW]?.setDisclosureOpen?.(owner, prefix + key, true)
    })
  }
  if (!column.contains(row) || cancelled() || row.closest('[hidden]')) return null
  // Opening disclosures commits again, so the landing is confirmed once more before anything moves.
  if (confirmed(read, mount, row, target) === undefined) return null
  // Place the mounted range before the caller awaits its final permission check.
  if (mount && refs.history.current) {
    const port = scrollport(refs.history.current)
    port.scrollTop += row.getBoundingClientRect().top - port.getBoundingClientRect().top - 24
  } else column[VIRTUAL_SCROLL]?.found(row)
  return row
}

interface ViewIdentity extends ViewRefs {
  readonly register: ChatViewSlotProps['registerChatViewport']
  readonly registerLegacy: ChatViewSlotProps['registerBookmarkViewport']
  readonly sessionId: ChatViewport['sessionId']
  readonly variant: ChatViewport['variant']
  readonly bindingId: string | undefined
  readonly historyEpoch: number | undefined
  readonly revision: number | undefined
}

/**
 * Publish one occurrence for its authorized lifetime, independent of streaming renders.
 * @param identity - Committed Session identity and DOM references.
 * @param state - Current live and detached readers.
 * @returns a ref holding the currently registered viewport, or undefined while unregistered.
 */
export function useChatViewSeek(identity: ViewIdentity, state: SeekState): RefObject<ChatViewport | undefined> {
  const latest = useRef(state)
  useLayoutEffect(() => { latest.current = state })
  const currentView = useRef<ChatViewport | undefined>(undefined)
  const { register, registerLegacy, sessionId, variant, bindingId, historyEpoch, revision, frame, live, history } = identity
  useLayoutEffect(() => {
    const root = frame.current
    const list = live.current
    if ((!register && !registerLegacy) || !root || !list || bindingId === undefined || historyEpoch === undefined) return
    const refs = { frame, live, history }
    let active: AbortController | undefined
    let disposed = false
    const view: ChatViewport = {
      sessionId, variant, root,
      get scrollport() { return scrollport(history.current ?? list) },
      pauseFollowing() {
        const follow = latest.current.following && !history.current
        latest.current.pause()
        return () => {
          if (!disposed && follow && !history.current) latest.current.resume()
        }
      },
      async seek(target, external) {
        if (disposed || !root.isConnected || target.sessionId !== sessionId || external.aborted) return null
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
          const result = seekRow(() => latest.current, refs, target, signal, bindingId, historyEpoch)
          return await Promise.race([result, aborted])
        } catch (_error) {
          // A disconnected reader cannot authorize a landing. The caller restores the source view.
          return null
        } finally {
          request.abort()
          if (active === request) active = undefined
        }
      },
      readNavigation() {
        if (disposed || !root.isConnected) return undefined
        const state = latest.current
        const mount = state.current
        const validMount = mount !== undefined && state.holds(mount.window.authority) ? mount : undefined
        const candidate = validMount === undefined ? null : history.current
        const region = candidate !== null && candidate.isConnected && root.contains(candidate) ? candidate : null
        return readChatNavigationSnapshot(
          root, region ?? live.current, region, state.historyControl.current, state.historyFailed,
        )
      },
    }
    if (register) currentView.current = view
    // The retired surface keeps its optional pause and its richer position, of which only the
    // identity fields reach placement; offset, ratio, fingerprint and owner stay with the consumer.
    const unregister = register ? register(view) : (registerLegacy as NonNullable<typeof registerLegacy>)({
      sessionId, variant, root,
      get scrollport() { return view.scrollport },
      pauseForBookmark: () => view.pauseFollowing(),
      seek: (position, signal) => view.seek({
        sessionId: position.sessionId, seq: position.seq, key: position.key,
        ...(position.part === undefined ? {} : { part: position.part }),
        ...(position.turnSeq === undefined ? {} : { turnSeq: position.turnSeq }),
        ...(position.pending === undefined ? {} : { pending: position.pending }),
        ...(position.disclosures === undefined ? {} : { disclosures: position.disclosures }),
      }, signal),
    })
    return () => {
      disposed = true
      active?.abort()
      unregister()
      if (currentView.current === view) currentView.current = undefined
    }
  }, [register, registerLegacy, sessionId, variant, bindingId, historyEpoch, revision, frame, live, history])
  return currentView
}
