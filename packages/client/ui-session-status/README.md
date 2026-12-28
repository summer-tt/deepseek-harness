---
description: "Client Session status table and useSessionStatus hook over Host reading records: running state, the effective pending interaction, and read or unread reminders shared by clients of one running Host."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-status

English | [中文](README.zh.md)

## Summary

Show each Session's running state, highest-precedence pending interaction, and read or unread reminder from one Client status table. Clients of one Host share manual marks and acknowledgements, including completions that occur while every client is offline. By default, a profile keeps these records across browser refreshes and Host restarts. Reading marks leave conversation history and model requests unchanged.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Web bundle's single `ui-session-status` row loads both faces: the Host reading service `ctx.sessionStatus` and, after [`dsh-client-ui-session`](../ui-session/README.md), the Client plugin, which the Web client requires at startup. A composition without this package has no status table and no `useSessionStatus` hook, and profiles without the Web bundle run no reading service. By default the Host writes `session-completion-reads.json` in its profile directory. It stores Session ids and creation times, completion event positions, times, turn numbers, outcomes, random tokens and reading marks. It stores no message text. There is no separate switch. To clear all reading records, stop the Host and remove the file. This leaves the Session logs intact.

Use the Session row menu to **Mark as read** or **Mark as unread**. All clients connected to that Host share the result; a failed operation leaves the previous reminder visible and reports failure. A completed, failed, or cancelled turn creates an unread reminder. History without a verified reminder starts read. A visible, focused main conversation acknowledges its loaded completion after a rendering frame. Cached previews, older pages and pending jumps do not acknowledge completions. Switching the main view to a Session, including restoring it after a page reload, clears its existing manual reminder after the content arrives. Window focus and further activity in the open Session preserve manual unread. Unread reminders do not imply task success and remain independent of running and pending-interaction status.

Components read the status table through the `useSessionStatus` root hook. A Client plugin that reads `ctx.uiSession.sessionStatus` adds `'uiSession'` and `'uiSession.sessionStatus'` to its `inject` list; without them, Cordis rejects the property read. A plugin whose components call `useSessionStatus` injects `'uiSession.sessionStatus'` as well, so the plugin unloads and reloads with the hook. The member is declared on ui-session's `UiSessionService`, the type of `ctx.uiSession`; a value annotated as the `UiSession` class does not show it.

| Member | Use |
|---|---|
| `getSnapshot()` / `subscribe(listener)` | Status by Session identity; the snapshot keeps its reference until a status fact changes, and a throwing listener is reported without stopping later listeners |
| `mark(sessionId, unread)` | Mark a Session read or unread; rejects while reading is not synchronized or when the Host rejects the mark |
| `readingReady` | Whether the current Host reading baseline has arrived |
| `setReadingView(binding, epoch, active)` | Register the main conversation and its rendered history generation. Call the returned disposer on replacement or unmount. |

Each `SessionStatus` has four fields:

| Field | Source |
|---|---|
| `running` | Host Session list baselines and direct local `api-session/status` events; absent until either establishes it. Relay Sessions take running state only from Controller-authorized list rows; relay snapshot companions and direct relay status events are ignored. Subagent catalog rows and retained subagent fallback rows establish or replace it only through a Host-confirmed `agentAvailable` on their list row; their display fallbacks do not. A revoked Session leaving the list drops its cached running state. |
| `pendingInteraction` | The same object `ctx.uiSession.pendingInteractions` publishes for that Session. Domain plugins register requests through `ctx.uiSession.registerPendingInteraction(precedence)`. |
| `completionUnread` | The Host record carries a manual unread mark, or its latest completed turn exceeds the read position. A visible, focused main conversation hides the latter while it displays the current history generation. |
| `completionFailed` | The Session is unread and its latest completed turn ended with an execution error this Host observed |

The Host face serves the `sessionStatus` Remote namespace with `mark` and `follow`; its failures use `session-status/not-found` and `session-status/unavailable`. The Client keeps its copy of the reading records private: no Client service other than `ctx.uiSession.sessionStatus` exposes them.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host assigns a fresh token to each live, Session-owned `turn/end` except synthetic restart and fork closers. A rewind retires the completion. After restart the Host sends its available baseline immediately, then verifies stored completions against the Session creation time, inherited prefix and latest applicable event before publishing them. It reads the log from the stored sequence number and checks the event time, turn and outcome. Marks never flush or alter the Session log.

The Client submits `throughTurn` and echoes `completionToken` when available. The Host ignores a retired token. It accepts turn-only positions up to its known completion until a rewind or reused turn makes those positions ambiguous. Each repeated turn starts unread. Automatic acknowledgements preserve `manualUnread`. The Host serializes file writes and publishes user marks after atomic replacement. A concurrent completion takes precedence over a delayed read.

Only the ordered subscription updates Client records. The Client uses `ctx.remote.$stream` and `RemoteSnapshotStream` while `ctx.remoteAccess` allows `sessionStatus/follow`. Each baseline replaces the table, including a relay's updated baseline after a remote Host disconnects. A `changed` frame replaces one record. The Client publishes bursts together, keeping the latest record per Session. A new baseline, disconnect or revocation discards unpublished changes. Revocation clears the Client copy and cancels pending automatic acknowledgements. LiveShare viewers keep `readingReady` false.

The Client combines list baselines, direct local `api-session/status` events, pending interactions and reading records under `ctx.uiSession.sessionStatus`. Relay Sessions (identities starting with `zr~`) do not consume raw status events: the Controller publishes authorized relay state through the list, where catalog-only and retained child rows carry Host-confirmed `agentAvailable`, and revocation removes their rows. Automatic acknowledgement requires the current main-view binding, matching Session and event-window epochs, and a loaded `turn/end` matching the observed sequence, time and turn. For older Hosts without tokens, the Client uses turn positions. Replacing the binding for the same Session preserves manual marks.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session UI adapter](../ui-session/README.md) — the parent `ctx.uiSession` service and pending-interaction registration.
- [Workspace browser](../ui-workspace/README.md) — row menu and reminders.

-----

<a id="model-experience"></a>
## Model Experience

None, as reading records and the status table add no tools, prompts, or Session events.

#### KV Cache effect

None; reading marks and the status table do not assemble model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

Reading state has these operational limits:

- **Concurrent explicit marks** — the last action processed by the Host wins. Delayed explicit read actions can clear a newer manual unread mark; there is no revision comparison. Automatic acknowledgements (`acknowledge`) never clear manual unread or read beyond their submitted position. The only automatic path that clears manual unread is the main-view switch rule above, including restoring the main view after a page reload; it applies only when that page is visible, focused, and showing the Session.
- **One Host process** — separate Host processes or machines do not synchronize with each other.
- **Storage and reload** — without a profile directory, records last only until service shutdown. A failed background save leaves live completions in memory and logs a warning. A failed mark keeps the previous record. If the profile file cannot be decoded, the Host preserves it and rejects writes until the file is repaired and the service reloaded. A missing or superseded completion is ignored.
- **Web profiles only** — the row lives in the Web bundle, so profiles without it run no reading service.
- **Metadata and transport failures** — a failed metadata lookup leaves reading state unchanged. A terminal stream or protocol failure disables reading commands until the page reloads; ordinary carrier loss reconnects automatically.
- **Unloaded and archived Sessions** — unloading a Session preserves its record. Archived rows hide unread styling and status and offer no reading mark in the row menu or shortcut.
- **Main-view visibility** — only the registered main conversation can acknowledge a completion. A view provider must report when history navigation or a covering panel prevents it from showing the live conversation.
- **No message counts or read receipts for other people** — the state belongs to the Host's owner and records Session-level reminders. LiveShare viewers cannot read or change it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
