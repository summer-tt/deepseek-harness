# Harness plugin practices

These rules follow from Harness mechanisms. Confirm every Service method, Event name, and dispatch mode named here before relying on it, through `cordis_inspect` (`Service`, `Event`) when available or the owning package's README and source; the installed Harness is the authority.

## Session and Chat APIs

Look up the package in `references/packages.md` and check its installed README and public types before adding a projection or proposing a Core change. A turn can contain several human inputs or none. Both position lists belong to the open Session and are absent from Session summaries.

| Task | Public API | Owning package |
|---|---|---|
| Find the start of each turn, including turns initiated by an agent | `turnOutline` gives the sequence number of `turn/start` | `@deepseek-ai/dsh-session-turn-outline` |
| Find each retained human prompt, including steering and image-only messages | `userInputPositions` gives one `{ turn, seq }` per input. Use the latest array after a rewind. | `@deepseek-ai/dsh-session-turn-outline` |
| Find mounted Chat views that can page through history | `chatNavigation.getSnapshot()` can return multiple views of one Session. Select the intended root and variant. | `@deepseek-ai/dsh-client-ui-chat` |
| Locate an exact message row in that view | `ChatViewport.seek(target, signal)` returns a promise. Treat `null` as an unconfirmed landing. | `@deepseek-ai/dsh-client-ui-chat` |
| Inspect mounted history rows and loading state | Use `ChatTurnTarget.navigationView?.()` for the focused occurrence and `ChatViewport.readNavigation?.()` for its current rows. If the view or snapshot is unavailable, wait for a fresh target. | `@deepseek-ai/dsh-client-ui-chat` |
| Toggle the Session panel or open a new session picker | Check `sessionPanelNavigation.prepareToggle` or `heroNavigation.preparePicker`. Pass through gestures with no prepared action. | `@deepseek-ai/dsh-client-ui-session-panel`, `@deepseek-ai/dsh-client-ui-conversation` |
| Add keyboard hints for image attachments | Use `imageNavigation.register` while the service is available. Release the policy on unload. The attachment rail owns the preview. | `@deepseek-ai/dsh-client-ui-attachment` |
| Move by turn or jump to a history edge | Check for `chatNavigation.getTurnTargets` before calling it. A cached preview may have a target before its viewport appears in the snapshot. | `@deepseek-ai/dsh-client-ui-chat` |
| Delete the previous word in a focused composer | Check for `conversationNavigation.deleteBackwardBy` before registering a local shortcut. Pass the focused root, `context.repeat === true` and a synchronous function that returns a UTF-16 start offset in the supplied detect text. The editor owns selection, protected nodes and undo. | `@deepseek-ai/dsh-client-ui-conversation`, `@deepseek-ai/dsh-client-shortcuts` |
| Move focus or resize the right sidebar | Check for `layout.prepareFocusMove` or `layout.prepareRightbarResize`. Pass the gesture through if preparation returns `undefined`. Run the returned action within the same dispatch. | `@deepseek-ai/dsh-client-ui-layout` |
| Cycle tabs in the focused sidebar pane | Check for `sidebarRight.prepareTabCycle`. Pass the target and direction. Leave input outside the focused pane alone. | `@deepseek-ai/dsh-client-ui-sidebar-right` |
| Add Stash controls to the composer and Hero preview | Check `conversation.input.stash`, `conversation.hero.stash` and the optional `stashActionsProvider` in the package README. Keep draft writes and recovery with the owning composer. | `@deepseek-ai/dsh-client-ui-conversation` |
| Derive new Session state from committed events on the Host | `await ctx.sessionProjections.register(definition)` returns a handle for the owning plugin. See “Performance” below. | `@deepseek-ai/dsh-session-projection` |

## Principles

1. **The session log is the only source of truth.** Anything the model sees must be reconstructable from committed session events; fork, resume, and replay derive from the log. Plugin memory is a derived cache.
2. **Registrations are effects owned by a context.** Plugin unload, agent disposal, slot collapse, and profile patches remove what was registered on the corresponding context. Choose the owning context. A registration on another context, such as `agent.ctx`, has two owners: keep its disposer in your plugin's own effect too, so either teardown removes it.
3. **The framework drives; the plugin computes.** Session projections, Conversation assembly, and slot rendering subscribe, cache, and publish for you. A plugin that subscribes, rescans, or writes DOM itself bypasses that incremental machinery.
4. **Extension points are shared; use the weakest mechanism that suffices.** From weakest to strongest: `ctx.tools.restrict()` can only remove tools; `ctx.tools.guard()` can only deny; waterfall listeners can rewrite and depend on registration order; `system-prompt/assemble` replaces the whole assembly. The stronger the mechanism, the more of other plugins' contributions you must preserve.
5. **Other plugins and other Harness versions read your data.** Unknown event types, older readers, and older cached state meet what you write; declare compatibility with the envelope fields and versions the Harness provides.
6. **Plugin UI is part of the Harness UI.** Users see one application, so a plugin uses the host's theme tokens, locale, and layout patterns, and matches the look and behavior of host components. Choose the rendering surface before writing any view; styling inside the wrong surface cannot recover consistency.

## Stability

- A waterfall listener (`agent/pre-step`, `agent/request`, `llm/stream`, `tools/pre-execute`, `tools/execute`, `tools/post-execute`) that does not own the decision must return `next()`. When rewriting an `agent/pre-step` decision, spread it (`{ ...decision, messages }`) so fields such as `startsRequestSeries` survive.
- A denial that must hold regardless of order is a `ctx.tools.guard()`; a guard is synchronous, so a decision that must await something, such as asking the user, returns `ask` from `tools/pre-execute`. Hiding tools from one agent is `ctx.tools.restrict()` on that agent's context; it keeps schema presentation, lookup, and execution aligned. Observe final tool outcomes on `tools/result`; use `tools/post-execute` only to transform a result. Do not listen to `system-prompt/assemble` to add or remove tools or text.
- Add prompt text with `ctx.systemPrompt.section()`. Add per-agent context with `agent.inject()`; it is logged as `agent/inbox/spliced` at call time and enters the next admitted step. `agent/request` listeners cannot change request messages.
- Register per-agent behavior on `agent.ctx`, obtained in an `agent/created` listener, so it is removed when that agent is disposed. Wrap it in one `agent.ctx.effect()` and also keep that disposer, keyed by agent, in your plugin's own effect; unloading the plugin does not dispose `agent.ctx` registrations by itself.
- Put optional services in `inject` or `ctx.inject([...], ...)` so the plugin stays inactive in profiles without them instead of throwing.
- Do not append session events with a new `type`. Readers accept an unknown stored event only when its envelope carries `ignorable: true`, and live `Session.append()` cannot set that marker, so the Session would refuse to reopen. `appendPluginRecord()` writes ignorable `plugin:` records, but it is reserved for DSH's experimental packages because a Session format migration keeps those records only on a best-effort basis. Derive state from existing events, or keep plugin-owned data in a storage service found through inspection.
- Put tunable values in the plugin's `Config` so users change them in `cordis.patch.yml`; the user's patch layer survives upgrades.

## Performance

- Keep per-session state derived from the log in a `ctx.sessionProjections` unit instead of subscribing to `session/event` and rescanning `session.events`. `apply(state, event)` is pure and synchronous and returns the same reference for events it ignores, so unchanged state costs nothing downstream. Read with `stateOf()`. A `view()` returns the same reference when its value is unchanged, which suppresses publication.
- Keep projection state plain JSON and bump `stateVersion` when fields or fold semantics change. The projection cache then checkpoints it, cold reads replay only the tail, and stale checkpoints are discarded.
- Wait on durable events such as `turn/end`, `assistant/message`, or `tool/result`; render live tokens from `agent/assistant-stream`. Do not poll `agent/status`. `whenIdle()` does not mean one follow-up finished: several inputs can share one running interval.
- A timer that starts work calls `agent.followup()`, which wakes the agent; `agent.inject()` does not wake it, so injected context can wait in the inbox until other input arrives. Clear the timer in the owning effect.

## UI

- Show a progress bar for a long-running operation the user waits for or monitors: measured progress when available, indeterminate otherwise.
- Render plugin pages as React components in a slot. Do not serve an HTML page from the Host and embed it in an iframe: an iframe document does not receive the host's theme tokens, light/dark switching, or `ctx.locale`.
- Style with the theme tokens (`--dsw-alias-*`) that `cordis_inspect` `Theme` lists when available; literal colors are for artwork only. A renamed token degrades appearance but never breaks rendering. Copy spacing, type sizes, and row patterns from an existing host page of the same kind; the Plugin Manager page is the reference for management lists.
- Do not `require('@deepseek-ai/dsh-client-ui-primitives')` or load any other Harness Client package as a module; `dsh.client.inject` entries only order activation and stay allowed. They change without notice, and a throwing component blanks your slot entry (console: `slot entry crashed in '<slot>'`). Write your own controls instead: copy markup, CSS, and behavior from the primitive's `src/*.tsx` and `*.module.css`, or from the rendered host control in the connected page. Rename copied classes under your plugin's prefix, keep only `--dsw-alias-*` token references, and keep behavior users rely on, such as Modal focus and Escape handling, `role="switch"` with `aria-checked`, and Tooltip placement.
- Contribute through slots: `ctx.slots.inject(ownerKey, () => ctx.slots.register(...))`. The callback's registrations are disposed when the owning declaration collapses and reinstalled when it returns. Read session data through the slot props' selector hooks, subscribing to the smallest slice. Do not write DOM outside your component or append to `document.body`.
- Add a Chat row by registering an event definition with `ctx.uiConversation.events.register()` and its view in the `conversation.chat.node` slot under the definition's `kind`, which is the renderer key; the Conversation layer owns paging, Turn and Step placement, and incremental assembly.
- When the Client needs a value derived from a session, declare `wire.view` on the Host projection. The value reaches the Client already computed; the Client does not fold session events itself.
