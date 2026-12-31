---
description: "Input trigger pipeline for the Web GUI: / and @ detection under the caret, the grouped candidate menu, and pick routing to registered sources; for users and maintainers of slash commands and references."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-input-trigger

English | [中文](README.zh.md)

## Summary

When users type `/` or `@` at the caret in the Web GUI, this package opens a grouped menu for slash commands, file references, and session references. It supports keyboard and pointer selection, including drill-down choices and launchers that open one candidate group. An optional per-trigger query policy can add multi-word queries, scope controls and menu copy; the pipeline keeps trigger validation, native `@@` grammar and request cancellation. A pick either invokes a command flow or inserts a reference for the consuming input surface to handle. The package affects browser presentation only; it does not assemble or send model requests.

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

Without a query policy, `@` follows the native reference grammar: a single token stops at horizontal spaces, `@@` is the session snapshot form, and a quoted path, a directory separator or a new trigger ends the token. `@@` keeps the menu open when empty. Escape preserves the draft. Selecting a result replaces the full query through the caret.

An optional query policy registered for a trigger extends its tokens: only a policy can claim a single `@` token spanning horizontal spaces that the native grammar rejects, decide scope, multi-word and empty-menu behavior, and supply scope button labels, hint, empty text and title match terms. The extended token never spans quotes, newlines, placeholders, path separators or a new trigger, and only a literal `@@` sets `doubleAt`.

Only `@@` sets `CandidateRequest.doubleAt` to request session context; a policy cannot set it. `referenceScope` controls which candidates to search. Rows marked `disabled` remain visible and cannot be selected by pointer or keyboard.

Mount this plugin alongside `ui-conversation`; the menu then appears in the input overlay when the user types a trigger under the caret. Grouped candidates render under title rows, or under the section headings a source attaches to its own rows; a pick routes to the source, and the consuming surface applies the result — a slash command opens its popup or executes, a reference inserts its inline token. Menu icons and navigation chevrons use the `--dsw-alias-menu-icon` color. A row shows its icon, its title (the candidate `label`, or the `name` when no label is given), the `name` as a trailing alias when the label is not the name in another letter case, and the description right-aligned; a query matches either the name or the label. When a policy supplies `controls`, its `options` render in the existing scope row with the given `ariaLabel`, labels and `disabled` flags, its optional `hint` and `emptyText` use the existing slots, and `terms` drive title match highlighting; without `controls`, a literal `@@` token shows only the snapshot hint and its settled-empty message.

<a id="query-policies"></a>
### Query policies

`ctx.inputTriggers.registerQueryPolicy(trigger, policy)` installs one optional `QueryPolicy` for a trigger character in this service instance and returns an idempotent disposer. A second registration for the same trigger throws until the first is disposed; registration or disposal closes only that trigger's open menus and aborts their in-flight candidate requests while sources stay registered. Register through `ctx.effect` so plugin unload releases it.

`QueryPolicy.resolve(request)` receives `{ query, doubleAt, previousScope?, previousExplicit?, selectedScope? }`: `query` is the raw untrimmed text between the trigger and the caret, `doubleAt` is true only for literal `@@`, `previousScope` and `previousExplicit` carry the prior hit while the same composer and trigger start continue, and `selectedScope` appears only on an explicit menu button click. Returning `undefined` falls back to native grammar; returning a `QueryPolicyDecision` supplies `referenceScope`, `explicitSession`, `multiWord`, `consumeEmpty`, `keepEmpty` and `controls` (`QueryPolicyControls`: `ariaLabel`, `options`, optional `hint` and `emptyText`, and `terms`). A policy that throws is caught and the token falls back to native grammar.

Policy state stays isolated per service instance, controller, composer, trigger start and scope; changing scope stops the old request, ignores late results and rematches, and `keepEmpty` keeps an all-empty settled menu open while `consumeEmpty` consumes Enter with no highlighted candidate. Native single `@` tokens without a policy carry no `referenceScope` or multi-word fields; literal `@@` keeps its session snapshot scope and explicit empty protection. Request, decision and controls types are exported from the `./client` entry. This package ships no policy; without one every trigger keeps its native grammar.

### Keyboard and mouse

The composer surface keeps focus while the menu is open: rows pick on mousedown, the highlight rides `aria-activedescendant`, and a pointer press outside both the menu and the composer card dismisses it. The default highlight is the first item in menu order and waits until every earlier group has settled, so a faster source cannot take priority. If a source publishes intermediate results, the highlight follows the selected candidate’s stable `id` across reordering. When that candidate disappears, the menu waits for the user to make a new selection. Opening it from the launcher button puts the keyboard back in the editor before the menu opens, so the arrows drive it there too. Space and Enter adjudication polls the optional `matchSpace`/`matchEnter` hooks in registration order; the first non-undefined answer wins, and a source can refuse a submission it cannot consume whole. Restoring a persisted command chip polls the optional `matchClaim` hook through `resolveClaim`: it awaits the source's own warmup and answers only a claim, never opening a popup, running an action, or executing the command. Tab acts on the highlighted completion: a candidate declaring `drill: true` routes through `onPick` with `action: 'drill'`, while an ordinary candidate settles through `action: 'pick'`; without a highlight Tab passes untouched so native focus traversal survives. Escape and Shift+Tab leave the menu instead, never settling: the exit gesture cannot consume or rewrite the draft. A dismissed menu stays dismissed: the same token re-tracked with the same query keeps its menu closed, so restoring the caret after a pointer dismissal — or after a settled command closes the surface it opened — cannot bring the menu back; typing a new query or moving to another token re-arms it. A drillable row's trailing chevron exposes the same second verb to pointer users. A source implementing the optional `header` hook additionally publishes crumbs above its group: the pipeline re-polls it on every hit with the live query and whether a drill, rather than typing, produced it, and a crumb pick routes back through `onPick` with `action: 'drill'`.

A source may implement `openReference(session, reference)` to open a draft reference without submitting it. Acceptance may precede asynchronous catalog loading. Chips route by source name; editable tokens route through the current source lexicon. Returning `false`, a missing source, or a disposed controller leaves the editor gesture unchanged.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Menus use the shared `MenuSurface` material, including the macOS backing for background blur; custom content follows the [menu rules](../../../docs/web-styling.md#component-rules).

<details>
<summary>Implementation internals — click to expand</summary>

`src/core/` is the pure core — trigger detection, menu reduction, and exact match, with zero React/DOM/cordis — while `src/client/service.ts` wires the core to the menu snapshot store, the per-hit candidate fetch (generation-gated, `AbortSignal`-superseded, failed sources dropping silently with a console record), and the pick paths. The service keeps one optional policy per trigger on its instance and passes a lookup to every controller; tracking resolves the policy before opening or refining a menu, and a policy change closes only menus owned by that trigger. Extended `@` detection for whitespace-separated tokens runs only when a policy exists for `@`. One `InputTriggerController` resolves per session scope (`sessionOf`); the conversation wiring layer drives `track`/`arbitrate`/`onSpace`/`adjudicate` on the controller. Local controllers warm sources on registration. Paired controllers wait for a foreground view with open history, including after reconnect. Sources whose `lexicon` rolls change after warm implement `subscribeLexicon` and the controller re-polls on each notification. `MenuView` self-registers into `conversation.input.overlay` (list kind, session scope) and renders null while closed. The `listbox` role sits on its scrolling viewport rather than the bounded shell, because a breadcrumb header is not an option and a listbox may not carry one; crumbs ride their own snapshot store beside the menu store, so the frozen reducer stays unaware of them. The overlay SlotMap merge lives here because the dependency direction (ui-conversation → ui-input-trigger) admits no reverse type import.

Menu picks and Enter adjudication carry the initiating composer’s `composerId` when a mounted view supplies it. For a composer-owned opening, only that view renders the menu and handles outside clicks. A source can use the same identity to open its own panel even when several views share one Session.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the trigger pipeline is not enough. They move from the pipeline to the sources that register into it and the shell that owns the input.

- [ui-commands](../ui-commands/README.md) — registers the `/` command source into this pipeline and owns the command popup shell.
- [ui-reference](../ui-reference/README.md) — registers the `@` file and session reference sources.
- [ui-conversation](../ui-conversation/README.md) — declares the input overlay slot and owns the composer and input machine.
- [Web client architecture](../../../docs/subsystems/web-client.md) — how browser plugin rows load and register slots.

-----

<a id="model-experience"></a>
## Model Experience

None, as the trigger pipeline is browser presentation only — picks produce command claims and reference inserts whose model-visible consequences are owned by the consuming host and input-machine packages.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define the current trigger pipeline. They are current package constraints, not a general menu comparison or a task backlog.

- **Global source layer only** — session-scope source registration (per-session shadowing) is designed but not enabled; the ledger tracks the trigger condition, a real per-session source need.
- **No shipped query policy** — the package renders the controls and multi-word or empty-menu behavior a policy supplies but registers none itself; without one, a single `@` token stops at horizontal spaces and no scope buttons render.
- **Overlay SlotMap merge home is split from slot ownership** — the sole `conversation.input.overlay` merge lives here, while ui-conversation owns its anchor, children declaration, and lifecycle because the dependency direction is ui-conversation → ui-input-trigger.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
