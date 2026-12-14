/** Byte-weighted Desktop logical pages for one version-checked local Host. */
import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import {
  DESKTOP_HISTORY_IPC_BYTES, DESKTOP_HISTORY_IPC_RECORDS, DESKTOP_HISTORY_PAGE_SIZE,
  DESKTOP_HISTORY_SEEK_RECORDS, fitsPrivateSeekWindow,
  cacheEntryOverhead, retainedWeightWithin, type DesktopHistoryAllocation,
  type DesktopHistoryOpening, type DesktopHistoryPageRequest, type DesktopHistorySeekRequest,
  type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'

type SessionId = SessionHistoryInvalidation['sessionId']

/** A private Host attests the old offsets strictly below this boundary for the new version. */
export type HistoryPrefix = { readonly previousHistoryVersion: string; readonly unchangedBeforeSeq: number }

export type Entry = DesktopHistoryWindow['entries'][number]
export type Journal = {
  readonly id: SessionId
  version: string
  suspended?: true
  /** Newest cut observed directly on the private reader, independent of renderer hints. */
  verifiedEnd?: number
  readonly header: DesktopHistoryWindow['header']
  readonly scope?: DesktopHistoryAllocation['scope']
  readonly pages: Map<number, Page>
  bytes: number
}
type Page = {
  readonly journal: Journal
  readonly index: number
  /**
   * `bytes` is the retained heap estimate used for LRU accounting; `encoded` is the
   * real JSON byte length, which is the only figure comparable with the private
   * Host's own ceiling. Keeping both avoids pricing one answer with two rulers.
   */
  readonly entries: Map<number, { readonly entry: Entry; readonly bytes: number; readonly encoded: number }>
  bytes: number
}

/**
 * Measure one record the way the private Host measures its own answer.
 * @param entry Retained wire record.
 * @returns UTF-8 JSON byte length of the record alone.
 */
function encodedBytes(entry: Entry): number {
  return Buffer.byteLength(JSON.stringify(entry))
}

/**
 * Read the exact offsets one seek named, without prices or a contiguous window.
 *
 * Every requested offset must already be retained under this generation; a single
 * missing offset is a complete miss rather than a shorter answer. The caller prices
 * the result itself, because only it holds the receipt the private Host just attested.
 * @param store Pages store that owns the LRU order and the journals.
 * @param id Authorized local Session.
 * @param request Exact half-open target window and verified journal generation.
 * @returns Every requested entry with its own measured size, or a miss.
 */
export function readSeekEntries(
  store: DesktopHistoryPages, id: SessionId, request: DesktopHistorySeekRequest,
): SeekEntries | undefined {
  const journal = store.journalOf(id)
  if (journal?.version !== request.historyVersion || request.startSeq >= request.endSeq) return undefined
  if (request.endSeq - request.startSeq > DESKTOP_HISTORY_SEEK_RECORDS) return undefined
  const entries: Entry[] = []
  const measured: number[] = []
  const touched = new Set<Page>()
  for (let seq = request.startSeq; seq < request.endSeq; seq++) {
    const page = journal.pages.get(Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE))
    const stored = page?.entries.get(seq)
    if (page === undefined || stored === undefined) return undefined
    touched.add(page)
    entries.push(stored.entry)
    measured.push(stored.encoded)
  }
  // The answer must cover exactly the window that was named: a caller that asked for
  // `[start, end)` cannot use a prefix, and claiming one would describe a shorter run.
  if (entries.length !== request.endSeq - request.startSeq) return undefined
  // The private Host refuses a window whose estimated heap exceeds this defence, and the
  // cache holds the very same shape, so it must refuse it too. Records may each have been
  // admitted under the wider checkout budget; combined, they can exceed this bound even
  // though their encoded bytes are far below the wire ceiling.
  if (!fitsPrivateSeekWindow(journal.header, entries, request.startSeq, retainedWeightWithin)) return undefined
  for (const page of touched) store.touch(page)
  return { journal, entries, measured }
}

/** One exact retained window before it is priced against the shared ceiling. */
export interface SeekEntries {
  readonly journal: { readonly header: DesktopHistoryWindow['header']; readonly version: string }
  readonly entries: Entry[]
  /** Pre-measured UTF-8 byte length of each entry, recorded when it was retained. */
  readonly measured: number[]
}

/** A single page LRU shared by all approved local Sessions. */
export class DesktopHistoryPages {
  private readonly journals = new Map<SessionId, Journal>()

  /**
   * @param id Local Session.
   * @returns Its retained journal, or undefined when nothing is retained.
   */
  journalOf(id: SessionId): Journal | undefined {
    const journal = this.journals.get(id)
    return journal?.suspended ? undefined : journal
  }

  /** @param id Session whose bytes remain charged while awaiting a private Host proof. */
  suspend(id: SessionId): void {
    this.openings.delete(id)
    const journal = this.journals.get(id)
    if (journal !== undefined) journal.suspended = true
  }

  /**
   * @param id Session whose cached offsets require verification.
   * @returns The prior version to ask the Host about. This grants no access to the records.
   */
  suspendedVersion(id: SessionId): string | undefined {
    const journal = this.journals.get(id)
    return journal?.suspended ? journal.version : undefined
  }
  /** Latest follow opening each Session's renderer accepted, independent of retained pages. */
  private readonly openings = new Map<SessionId, DesktopHistoryOpening>()
  private readonly lru = new Set<Page>()
  private bytes = 0

  /** Estimated weight of every retained page. */
  get weight(): number { return this.bytes }

  /** @returns One accounting row for each Session with retained pages. */
  allocations(): DesktopHistoryAllocation[] {
    return Array.from(this.journals.values(), ({ id, bytes, scope }) => ({
      address: { kind: 'session', sessionId: id }, estimatedBytes: bytes, ...(scope === undefined ? {} : { scope }),
    }))
  }

  /** Discard all pages and address metadata. */
  clear(): void {
    this.journals.clear()
    this.openings.clear()
    this.lru.clear()
    this.bytes = 0
  }

  /** @param id Invalidated local Session. */
  invalidate(id: SessionId): void {
    this.openings.delete(id)
    const journal = this.journals.get(id)
    if (journal !== undefined) for (const page of journal.pages.values()) this.delete(page)
  }

  /**
   * @param id Local Session.
   * @param version Exact history generation.
   * @param startSeq Inclusive offset to scan from.
   * @param endSeq Exclusive offset to scan to.
   * @returns The first ascending subrange of `[startSeq, endSeq)` this version does not retain yet.
   */
  missingRange(
    id: SessionId, version: string, startSeq: number, endSeq: number,
  ): { readonly startSeq: number; readonly endSeq: number } | undefined {
    const journal = this.journalOf(id)
    const held = journal !== undefined && journal.version === version ? journal : undefined
    const retains = (seq: number): boolean =>
      held?.pages.get(Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE))?.entries.has(seq) === true
    for (let seq = startSeq; seq < endSeq; seq++) {
      if (retains(seq)) continue
      let end = seq + 1
      while (end < endSeq && !retains(end)) end += 1
      return { startSeq: seq, endSeq: end }
    }
    return undefined
  }

  /**
   * @param version Journal generation checked by the private Host.
   * @param window Contiguous exact records from one approved cut.
   * @param sessionLimit Per-Session byte budget.
   * @param totalLimit Remaining app-wide byte budget.
   * @param scope Current relay authorization, omitted for a local Session.
   * @param prefix Host-confirmed offsets preserved across a version change. Without proof the old pages expire.
   * @returns Whether retention changed the cache allocation.
   */
  retain(version: string, window: DesktopHistoryWindow, sessionLimit: number, totalLimit: number,
    scope?: DesktopHistoryAllocation['scope'], prefix?: HistoryPrefix): boolean {
    const id = window.header.id
    let changed = false
    let journal = this.journals.get(id)
    if (journal !== undefined) {
      const sameGrant = journal.scope?.serverId === scope?.serverId && journal.scope?.cacheEpoch === scope?.cacheEpoch
        && journal.scope?.cacheRevision === scope?.cacheRevision
      const replaced = journal.version !== version
      if (!sameGrant || replaced || journal.suspended) {
        changed = true
        // A fresh read of the suspended version authorizes only the records supplied in this window.
        if (sameGrant && replaced && prefix?.previousHistoryVersion === journal.version
          && isDeepStrictEqual(journal.header, window.header)) {
          this.openings.delete(id)
          this.truncate(journal, prefix.unchangedBeforeSeq)
          journal.version = version
          delete journal.verifiedEnd
          delete journal.suspended
        } else {
          this.invalidate(id)
          journal = undefined
        }
      }
    }
    journal ??= { id, version, header: window.header, pages: new Map(), bytes: 0, ...(scope === undefined ? {} : { scope }) }
    for (const entry of window.entries) {
      const seq = entry.event.seq
      const existing = journal.pages.get(Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE))?.entries.get(seq)
      if (existing !== undefined && !isDeepStrictEqual(existing.entry, entry)) {
        this.invalidate(id)
        return true
      }
    }
    const limit = Math.min(sessionLimit, totalLimit)
    const overhead = cacheEntryOverhead(id) + (retainedWeightWithin(window.header, limit) ?? limit)
    for (const entry of window.entries) {
      const seq = entry.event.seq
      const index = Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE)
      let page = journal.pages.get(index)
      if (page?.entries.has(seq)) { this.touch(page); continue }
      const stored = retainedWeightWithin(entry, Math.min(limit, DESKTOP_HISTORY_IPC_BYTES) - overhead - 64)
      if (stored === undefined) continue
      const bytes = stored + 64
      if (page === undefined) {
        page = { journal, index, entries: new Map(), bytes: overhead }
        journal.pages.set(index, page)
        this.journals.set(id, journal)
        this.bytes += overhead
        journal.bytes += overhead
      }
      // Keep the latest offsets within a partial page when the Session budget is unusually small.
      for (const [oldSeq, old] of page.entries) {
        if (page.bytes + bytes <= limit) break
        if (oldSeq >= seq) break
        this.removeEntry(page, oldSeq, old.bytes)
      }
      if (page.bytes + bytes > limit) continue
      changed = true
      page.entries.set(seq, { entry, bytes, encoded: encodedBytes(entry) })
      page.bytes += bytes
      journal.bytes += bytes
      this.bytes += bytes
      this.touch(page)
    }
    this.trimSession(journal, sessionLimit)
    this.trimTotal(totalLimit)
    return changed
  }

  /**
   * Record a cut only after its private Host response was admitted to this journal.
   * @param id Local or relay Session identity.
   * @param version Current history generation.
   * @param cursor Inclusive Host cut, possibly newer than the retained records.
   */
  observeCut(id: SessionId, version: string, cursor: number): void {
    const journal = this.journalOf(id)
    if (journal?.version === version && Number.isSafeInteger(cursor + 1)) {
      journal.verifiedEnd = Math.max(journal.verifiedEnd ?? 0, cursor + 1)
    }
  }

  /**
   * Check the last proven record without assembling a window for each checkout.
   * @param id Session being reopened.
   * @returns The journal if the latest observed cut is still available.
   */
  previewJournal(id: SessionId): Journal | undefined {
    const journal = this.journalOf(id)
    if (!journal?.verifiedEnd) return undefined
    const last = journal.verifiedEnd - 1
    return journal.pages.get(Math.floor(last / DESKTOP_HISTORY_PAGE_SIZE))?.entries.has(last) ? journal : undefined
  }

  /**
   * Read only the contiguous tail of an authoritative journal. Leave earlier gaps for ordinary paging.
   * @param journal Verified, currently admitted journal.
   * @returns A bounded first display. Older records remain available to exact reads.
   */
  preview(journal: Journal): DesktopHistoryWindow | undefined {
    const end = journal.verifiedEnd
    if (end === undefined) return undefined
    let start = end
    // Bound transient assembly separately from the user's cache size, even with a multi-GiB budget.
    let remaining = 32 * 1024 * 1024
    while (start > 0) {
      const seq = start - 1
      const stored = journal.pages.get(Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE))?.entries.get(seq)
      if (stored === undefined || stored.bytes > remaining) break
      remaining -= stored.bytes
      start = seq
    }
    if (start === end) return undefined
    const entries = this.readRange(journal.id, journal.version, start, end)
    return entries && { header: journal.header, entries, historyVersion: journal.version, hasMore: start > 0 }
  }

  /**
   * @param id Local Session.
   * @param opening Exact range a renderer accepted from this journal generation's follow opening.
   * @returns Whether the new descriptor replaced a different retained one.
   */
  acceptOpening(id: SessionId, opening: DesktopHistoryOpening): boolean {
    if (opening.historyVersion === this.suspendedVersion(id)) return false
    const previous = this.openings.get(id)
    // A descriptor is recorded independently of retained pages: retention and this
    // record arrive as separate IPC calls, and the read is re-checked on every use.
    this.openings.delete(id)
    this.openings.set(id, opening)
    return previous?.historyVersion !== opening.historyVersion
      || previous.startSeq !== opening.startSeq || previous.endSeq !== opening.endSeq
  }

  /**
   * @param id Local Session.
   * @returns The latest accepted opening descriptor, whatever pages remain retained.
   */
  acceptedOpening(id: SessionId): DesktopHistoryOpening | undefined {
    return this.openings.get(id)
  }

  /**
   * Drop a descriptor whose body can no longer be reproduced in full.
   * @param id Local Session.
   */
  forgetOpening(id: SessionId): void {
    this.openings.delete(id)
  }

  /**
   * @param id Local Session.
   * @param version Exact history generation.
   * @param startSeq Inclusive first offset.
   * @param endSeq Exclusive last offset.
   * @returns Every claimed entry in order, or undefined when any offset is absent or the version differs.
   */
  readRange(id: SessionId, version: string, startSeq: number, endSeq: number): Entry[] | undefined {
    const journal = this.journalOf(id)
    if (journal?.version !== version || endSeq <= startSeq) return undefined
    const entries: Entry[] = []
    const touched = new Set<Page>()
    for (let seq = startSeq; seq < endSeq; seq++) {
      const page = journal.pages.get(Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE))
      const stored = page?.entries.get(seq)
      if (page === undefined || stored === undefined) return undefined
      touched.add(page)
      entries.push(stored.entry)
    }
    for (const page of touched) this.touch(page)
    return entries
  }

  /**
   * @param id Authorized local Session.
   * @param request Exact older-page criteria and verified journal generation.
   * @returns The full requested page, or a miss when bytes, offsets, or Turn alignment are uncertain.
   */
  read(id: SessionId, request: DesktopHistoryPageRequest): DesktopHistoryWindow | undefined {
    const journal = this.journalOf(id)
    if (journal?.version !== request.historyVersion || request.beforeSeq === 0) return undefined
    const entries: Entry[] = []
    const touched = new Set<Page>()
    const overhead = retainedWeightWithin(journal.header, DESKTOP_HISTORY_IPC_BYTES)
    if (overhead === undefined) return undefined
    let bytes = 1024 + overhead
    let messages = 0
    let turns = 0
    let cut = 0
    for (let seq = request.beforeSeq - 1; seq >= cut; seq--) {
      if (entries.length === DESKTOP_HISTORY_IPC_RECORDS) return undefined
      const page = journal.pages.get(Math.floor(seq / DESKTOP_HISTORY_PAGE_SIZE))
      const stored = page?.entries.get(seq)
      if (page === undefined || stored === undefined || (bytes += stored.bytes) > DESKTOP_HISTORY_IPC_BYTES) return undefined
      touched.add(page)
      entries.push(stored.entry)
      if (cut > 0 || messages === request.maxMessages) continue
      const event = stored.entry.event
      if (event.type === 'turn/start' && ++turns >= request.minTurns && messages >= request.minMessages) break
      if ((event.type === 'user/message' || event.type === 'assistant/message')
        && event.surfaceOp === 'append' && ++messages === request.maxMessages) {
        cut = event.seq
        const sources = event.sourceEventSeqs
        if (sources !== undefined && !Array.isArray(sources)) return undefined
        for (const source of sources ?? []) {
          if (typeof source !== 'number' || !Number.isSafeInteger(source) || source < 0 || source > seq) return undefined
          cut = Math.min(cut, source)
        }
      }
    }
    for (const page of touched) this.touch(page)
    entries.reverse()
    return { header: journal.header, entries, hasMore: (entries[0]?.event.seq ?? 0) > 0, historyVersion: journal.version }
  }

  /**
   * @param sessionLimit Current per-Session byte budget.
   * @param totalLimit Remaining app-wide byte budget.
   * @param remaining Subtract any per-document reservations for the same Session.
   */
  trim(sessionLimit: number, totalLimit: number,
    remaining?: (address: DesktopHistoryAllocation['address'], scope?: DesktopHistoryAllocation['scope']) => number): void {
    for (const journal of this.journals.values()) {
      this.trimSession(journal, remaining?.({ kind: 'session', sessionId: journal.id }, journal.scope) ?? sessionLimit)
    }
    this.trimTotal(totalLimit)
  }

  private removeEntry(page: Page, seq: number, bytes: number): void {
    page.entries.delete(seq)
    page.bytes -= bytes
    page.journal.bytes -= bytes
    this.bytes -= bytes
  }

  private truncate(journal: Journal, endSeq: number): void {
    for (const page of journal.pages.values()) {
      const start = page.index * DESKTOP_HISTORY_PAGE_SIZE
      if (start >= endSeq) this.delete(page)
      else if (start + DESKTOP_HISTORY_PAGE_SIZE > endSeq) {
        for (const [seq, entry] of page.entries) if (seq >= endSeq) this.removeEntry(page, seq, entry.bytes)
        if (page.entries.size === 0) this.delete(page)
      }
    }
  }

  private trimSession(journal: Journal, limit: number): void {
    // This Map carries the local order because touch() updates both indexes.
    for (const page of journal.pages.values()) {
      if (journal.bytes <= limit) break
      this.delete(page)
    }
  }

  private trimTotal(limit: number): void {
    for (const page of this.lru) {
      if (this.bytes <= limit) break
      this.delete(page)
    }
  }

  /**
   * @param page Page whose LRU recency and per-journal order move to the front.
   */
  touch(page: Page): void {
    this.lru.delete(page)
    this.lru.add(page)
    const { journal, index } = page
    journal.pages.delete(index)
    journal.pages.set(index, page)
  }

  private delete(page: Page): void {
    const { journal, index, bytes } = page
    this.lru.delete(page)
    journal.pages.delete(index)
    journal.bytes -= bytes
    this.bytes -= bytes
    if (journal.pages.size === 0) {
      this.journals.delete(journal.id)
      // A descriptor without retained pages describes bytes Main can no longer produce, so it
      // leaves with the last page instead of outliving its body.
      this.openings.delete(journal.id)
    }
  }
}
