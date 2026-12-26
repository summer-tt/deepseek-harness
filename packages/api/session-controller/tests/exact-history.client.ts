import type { SessionFace } from '../src/client/index.ts'

/** The built-in Session always supplies both methods, even when a Host cannot serve a page. */
export function assertExactHistory(session: SessionFace): asserts session is SessionFace &
  Required<Pick<SessionFace, 'seekHistory' | 'holdsSeekAuthority'>> {
  if (typeof session.seekHistory !== 'function' || typeof session.holdsSeekAuthority !== 'function') {
    throw new Error('missing exact history support on the built-in Session')
  }
}
