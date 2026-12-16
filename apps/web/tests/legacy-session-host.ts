/** Replay Host capability differences on the browser's multiplexed session streams. */
import type { Page } from 'playwright'
import { parseRemoteStreamClientMessage, parseRemoteStreamServerMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol'

/**
 * Present a Host with direct prompt admission and inline queue edits. Session data and RPCs still use the real Host.
 * @param page - Browser page before navigation.
 */
export async function emulateLegacySessionHost(page: Page): Promise<void> {
  await page.routeWebSocket(url => url.pathname.endsWith('/api/remote.mux'), (socket) => {
    const server = socket.connectToServer()
    const streams = new Map<string, string>()
    socket.onMessage((message) => {
      const frame = parseRemoteStreamClientMessage(String(message))
      if (frame.type === 'open') streams.set(frame.streamId, frame.endpoint)
      server.send(message)
    })
    server.onMessage((message) => {
      const frame = parseRemoteStreamServerMessage(String(message))
      const endpoint = streams.get(frame.streamId)
      if (frame.type === 'item' && endpoint === '$events' && typeof frame.value === 'object'
        && frame.value !== null && 'event' in frame.value && frame.value.event === 'api-session/history-owner') {
        socket.send(JSON.stringify(frame, (key, value: unknown) => key === 'supportsExpectedPromptTurn' ? undefined : value))
      } else if (frame.type === 'item' && (endpoint === 'session/control' || endpoint === 'session/follow')) {
        socket.send(JSON.stringify(frame, (key, value: unknown) => key === 'queueActionsVersion' ? undefined : value))
      } else socket.send(message)
    })
  })
}
