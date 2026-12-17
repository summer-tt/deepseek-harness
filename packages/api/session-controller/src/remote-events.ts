/** Session Controller events available to a Remote Event assembly. */
type SessionControllerRemoteEvent =
  | 'api-session/activity'
  | 'api-session/added'
  | 'api-session/error'
  | 'api-session/history-unshared'
  | 'api-session/history-rewound'
  | 'api-session/history-owner'
  | 'api-session/history-route'
  | 'api-session/relay-snapshot'
  | 'api-session/relay-sync-state'
  | 'api-session/removed'
  | 'api-session/status'
  | 'api-session/title-refreshed'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteEventSelection extends
    Record<SessionControllerRemoteEvent, true> {}
}

export {}
