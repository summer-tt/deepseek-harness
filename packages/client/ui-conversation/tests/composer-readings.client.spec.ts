// @vitest-environment jsdom

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useComposerReadings } from '../src/client/skeleton/composer-readings.ts'

afterEach(cleanup)

type Target = { id: string; owner?: string; route?: string; removed?: boolean }
const first = { id: 'session-a', owner: 'owner-a', route: 'route-a' } satisfies Target

function mount(initialProps: Target = first) {
  return renderHook(({ id, owner, route, removed = false }: Target) => {
    const snapshot = { removed, promptHistoryOwner: owner, promptRouteIdentity: route } as SessionSnapshot
    const useSession = <T>(select: (state: SessionSnapshot) => T) => select(snapshot)
    return useComposerReadings(useSession, brandString<SessionId>(id)).readings
  }, { initialProps })
}

describe('composer readings', () => {
  it('restores each authorized session on return, only within the same composer lifetime', () => {
    const { result, rerender, unmount } = mount()
    result.current?.remember('context', 25)
    const second = { ...first, id: 'session-b' }
    rerender(second)
    expect(result.current?.read('context')).toBeUndefined()
    result.current?.remember('context', 50)
    rerender(first)
    expect(result.current?.read('context')).toBe(25)
    rerender(second)
    expect(result.current?.read('context')).toBe(50)
    unmount()
    expect(mount().result.current?.read('context')).toBeUndefined()
  })

  it.each([
    { ...first, owner: 'owner-b' },
    { ...first, route: 'route-b' },
    { ...first, removed: true },
    { id: first.id, route: first.route },
  ])('invalidates the old reading across an authority change to %o', (next) => {
    const { result, rerender } = mount()
    result.current?.remember('context', 25)
    expect(result.current?.read('context')).toBe(25)
    rerender(next)
    expect(result.current?.read('context')).toBeUndefined()
    rerender(first)
    expect(result.current?.read('context')).toBeUndefined()
  })
})
