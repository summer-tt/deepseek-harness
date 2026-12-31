/** Retired Host bookmark type names and call signatures: consumers can still annotate against them. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as HostPlugin from '../src/index.ts'
import { apply, type BookmarkService, type BookmarkValidity } from '../src/index.ts'
import type { BookmarkEdit, BookmarkResult, BookmarkSnapshot } from '../src/bookmark-store/wire.ts'
import type { BookmarkCheck } from '../src/bookmark-valid/types.ts'

describe('retired bookmark Host type names', () => {
  it('keeps the catalog signatures over the original wire types', () => {
    const catalog = {
      list: (): BookmarkSnapshot => ({ revision: 0, slots: [] }),
      edit: (request: BookmarkEdit): BookmarkResult =>
        ({ conflict: false, snapshot: { revision: 0, slots: request.changes } }),
      follow: async function * follow(_signal: AbortSignal): AsyncIterable<number> { yield 0 },
    } satisfies BookmarkService
    // The retired name still describes a value, so an implementation is assignable to it.
    const service: BookmarkService = catalog
    const edit: BookmarkEdit = { changes: [{ key: 'a', revision: 1, bookmark: null }] }
    expect(service.list()).toEqual({ revision: 0, slots: [] })
    expect(service.edit(edit).snapshot.slots).toBe(edit.changes)
  })

  it('keeps the Session-scoped check signature over the original request type', async () => {
    const authority = {
      check: async (request: BookmarkCheck, _signal: AbortSignal): Promise<'ok' | 'changed' | 'rewound' | 'unavailable'> =>
        (request.seq < 0 ? 'changed' : 'ok'),
    } satisfies BookmarkValidity
    const validity: BookmarkValidity = authority
    const request: BookmarkCheck = { sessionId: 's1' as BookmarkCheck['sessionId'], seq: 4 }
    expect(await validity.check(request, new AbortController().signal)).toBe('ok')
    expect(await validity.check({ ...request, seq: -1 }, new AbortController().signal)).toBe('changed')
  })

  it('rejects a call that does not match the retired signatures', () => {
    // Each assertion fails to compile if a retired signature drifts, so the export cannot
    // silently narrow into a different contract.
    const accept = (service: BookmarkService, validity: BookmarkValidity): void => {
      // @ts-expect-error `list` takes no argument.
      void service.list(1)
      // @ts-expect-error `edit` requires the original request type.
      void service.edit({ changes: 1 })
      // @ts-expect-error `follow` requires the subscriber lifetime.
      void service.follow()
      // @ts-expect-error `check` requires both the request and the cancellation signal.
      void validity.check({ sessionId: 's1' as BookmarkCheck['sessionId'], seq: 1 })
    }
    expect(accept).toBeTypeOf('function')
  })

  it('exports both names as types only, with no runtime placeholder service', () => {
    // A value under either name would make the Host entry carry a placeholder service.
    expect('BookmarkService' in HostPlugin).toBe(false)
    expect('BookmarkValidity' in HostPlugin).toBe(false)
    expect(Object.keys(HostPlugin).sort()).toEqual([
      'CHAT_SETTINGS_NAMESPACE', 'Config', 'DEFAULT_TRANSCRIPT_VIEW_MODE',
      'LEGACY_EXPANDED_TRANSCRIPT_VIEW_MODE', 'LEGACY_TRANSCRIPT_VIEW_MODE',
      'TRANSCRIPT_VIEW_FIELD', 'TRANSCRIPT_VIEW_MODES', 'apply',
    ])
  })

  it('merges no Cordis Context key, so the owning plugin alone declares the services', () => {
    const ctx = new Context()
    apply(ctx)
    // @ts-expect-error `bookmarks` is no longer a Context service; its plugin merges its own key.
    void ctx.bookmarks
    // @ts-expect-error `bookmarkValidity` is no longer a Context service; its plugin merges its own key.
    void ctx.bookmarkValidity
    expect(Object.keys(ctx.reflect.props)).not.toContain('bookmarks')
    expect(Object.keys(ctx.reflect.props)).not.toContain('bookmarkValidity')
  })
})
