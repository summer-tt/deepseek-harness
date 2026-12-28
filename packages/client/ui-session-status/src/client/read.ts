/** Host reading records installed under the Session status table: the access-gated stream and acknowledgements. */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteSnapshotStream, type RemoteStreamCarrierFailure } from '@deepseek-ai/dsh-api-gateway/client'
// Type-only: declares the `remoteAccess` Client service.
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: declares the `sessions` Controller service.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionReadFrame } from '../types.ts'
import { installReadingAcknowledgements } from './acknowledge.ts'
import type { UiSessionStatus } from './status.ts'

type SessionReadBaseline = Extract<SessionReadFrame, { type: 'baseline' }>
type SessionReadChange = Extract<SessionReadFrame, { type: 'changed' }>
  | { readonly type: 'replace'; readonly items: SessionReadBaseline['items'] }

const CARRIER_LOST: RemoteStreamCarrierFailure['code'] = 'gateway/carrier-lost'

/**
 * Follow Host reading records into the status table's reading model and acknowledge reading in the visible main view.
 * The stream runs only while the current Peer may follow it, so a LiveShare viewer opens no stream and keeps
 * `readingReady` false; carrier reconnection replaces the complete reading baseline.
 * @param ctx - Client root context with `remote`, `remoteAccess`, and `sessions`.
 * @param status - status table whose reading model receives the records.
 */
export function installReading(ctx: Context, status: UiSessionStatus): void {
  const reading = status.reading
  installReadingAcknowledgements(ctx, ctx.sessions, reading)
  // Each access grant runs one stream. Disposal stops failure reports and carrier retries at once, but a frame
  // already handed to the consumer can still arrive, so a revoked or superseded stream's frames are discarded.
  let active: object | undefined
  const granted = (): boolean => active !== undefined
  ctx.remoteAccess.whenAccess('sessionStatus/follow', function* () {
    const token = {}
    active = token
    const current = (): boolean => active === token
    const stream = ctx.remote.$stream<SessionReadBaseline | SessionReadChange>({
      name: 'Session reading state',
      async *open(signal) {
        // A relay can replace its merged table when a remote Host leaves the current connection.
        let opened = false
        for await (const frame of ctx.remote.sessionStatus.follow(signal)) {
          if (opened && frame.type === 'baseline') yield { type: 'replace', items: frame.items }
          else yield frame
          opened = true
        }
      },
      carrierFailed: () => { if (current()) reading.disconnected() },
      ended: (): RemoteStreamCarrierFailure => Object.assign(
        new Error('Session reading state stream ended'), { code: CARRIER_LOST },
      ),
    })
    const control = new RemoteSnapshotStream<SessionReadBaseline, SessionReadChange>(stream, {
      name: 'Session reading state',
      isSnapshot: (frame): frame is SessionReadBaseline => frame.type === 'baseline',
      replace: (frame) => { if (current()) reading.replace(frame.items) },
      update: (frame) => {
        if (!current()) return
        if (frame.type === 'replace') reading.replace(frame.items)
        else reading.enqueue(frame.state)
      },
      failed: (error) => {
        if (!current()) return
        reading.disconnected()
        console.error('[session-status] Reminders could not be synchronized. Reload the page to reconnect:', error)
      },
    })
    control.start()
    yield async () => {
      active = undefined
      reading.revoked()
      await control.dispose()
      // A later grant owns readiness once it starts; otherwise reading stays unavailable.
      if (!granted()) reading.disconnected()
    }
  })
}
