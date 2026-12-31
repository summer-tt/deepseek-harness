---
description: "Web @file and @session reference source for the composer: candidates, ordering, and atomic inline references (unified file/session picking)."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-reference

English | [中文](README.zh.md)

## Summary

Use the `@` menu to mention files, folders, or Sessions. Files appear first, and either group remains available if the other cannot load. Picking a row or dropping a Session on the composer inserts an atomic reference with a stable clipboard form. You can browse folders without closing the menu. The Host validates same-Host mentions before capturing context. Cross-Host targets travel as plain text.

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

With this package and a Host `ctx.fileReferences` provider, `@` lists files followed by sessions. Use `@@` to search sessions alone and `@"…` for files alone. `@releasenotes` matches across spaces within a single token. An optional query-policy plugin can add the All, Files and Sessions controls and multi-word queries such as `@release notes`; without one, a single `@` token stops at a space. A `referenceScope` request restricts a source to its candidate family.

Queries match titles, names, ids and paths with the shared search rule: case, width and diacritics are ignored, names and titles match fuzzily, and ids and paths match as substrings. Picking a result keeps its original name and target, including across Hosts. Reference search is literal and fuzzy by default; pinyin spelling and other enhanced matching come from an optional plugin that registers `reference/search-policy` on the Host for file and session discovery and on the Client for session filtering. This package ships no such policy and loads no pronunciation dictionary.

Side-chat candidates show a marker and a visible parent Session title only when an optional plugin claims them through the Client `reference/candidate-description` bail event. The request carries the Session `origin` when the visible catalog records one, and `parentTitle` only when the parent is listed with a non-empty title. The claimed `label` is placed between the Host label and duplicate suffix; its optional `detail` appears after the no-context hint in a disabled row, otherwise before the location and age. A listener error logs a fixed warning without changing the native description; without a claim the row shows no side-chat marker or parent title. These details appear only in the menu and never change the inserted mention or identity.

### What a pick inserts

A file closes completion as an atomic inline reference displayed with a file glyph and business-color filename. A directory row carries two verbs: the settling pick (row click or Enter) resolves the folder itself as the same kind of atomic reference — folder glyph, trailing-slash label, canonical `@dir/` mention as its serialized form — while the drill action (Tab or the row's chevron) keeps plain editable path text with a folder glyph and the menu active at its trailing slash, so you can descend another level. A settled file or folder reference carries the absolute path, the listed path joined to the Session's current working directory, so the sent text names the same file after that directory changes; drill text stays relative to it. The reference keeps the listed spelling when the Session's directory is unknown or the absolute path cannot be written as a mention. Paths containing whitespace use `@"path with spaces"`, and a quote the user opened explicitly remains quoted.

Within one Host, `@` and a dropped Session insert `@[label](dsh-session-id:…)` for identity only. `@@` inserts `@[label](dsh-session:…)` and the session-reference service captures a conversation snapshot at `agent/pre-step`. Copying preserves the mode. An installed query policy can narrow a single `@` query to files or sessions; only literal `@@` requests a snapshot. Cross-Host results stay visible but disabled under `@@`.

A cross-Host pick or drop sends and copies `@title [DSH session target: …]` when Zen supplies a trusted peer address. Without one, the chip displays “Address unavailable” and its text carries `[DSH session target unavailable from this Host]`. Neither form requests a Session snapshot.

The shared file context menu ends with **Add to chat**. It inserts the clicked file as the same kind of reference into that Session’s draft, preserves existing text and selection, and returns focus without sending. The reference captures the resolved absolute path; line numbers are not included. The action is disabled when the Session cannot be edited at the moment the menu opens or the path cannot use the mention grammar; a draft that becomes uneditable while the menu stays open makes the action report failure instead of inserting. An open menu updates its label and failure feedback when the interface language changes.

### Drag a Session onto the composer

Drag a Session row from the Session list onto a composer to reference that Session in its draft. While the pointer is over a composer, the composer shows a **Reference this session** target and the right Sidebar's **Open in sidebar** target hides, so only the target a release would use is on screen. Every composer on screen that can take the reference has its own target, including the Conversation of a Session open in the right Sidebar. Dropping inserts an atomic Session reference at the caret the draft last held. It uses the same Host addressing rules as the `@` menu and is labelled with the Session's title, or with its id when the Session list has no title for it. It replaces no text: a selected range stays, and the reference follows it. The keyboard returns to the draft with the caret after the reference, and one undo removes it. The drop sends nothing, leaves the list order unchanged, and does not open the Session.

A composer offers a target when it is visible, shows its draft for editing, and that draft can take a reference at the moment the drag starts: nothing but a drop target covers the composer's center, the composer is not standing in as the Workspace picker of a blank Session whose Workspace was removed, the dragged Session is listed, non-blank, unarchived and is not the composer's own, no submission is in progress, the composer is not blocked, and its Session is neither removed nor a non-continuable subagent. If the draft stops being editable or shown, or the Session is archived or leaves the list before the drop, that composer reports that the Session could not be referenced and its draft and focus stay as they were.

### Sent file and folder mentions

In sent messages, queued rows, and local echoes, an `@path` or `@"path"` token renders as a file or folder reference only after the Session's filesystem confirms the path exists. Until then, and for a path that does not exist, such as a hand-typed `@notes`, the original text stays verbatim; email addresses never match. A candidate picked and sent in the same Session during one page load counts as confirmed, so its echo shows the reference immediately.

### Failure behavior

The lookups settle independently. A failed file lookup yields no files. A temporary Session lookup failure keeps matching catalog entries. An explicit access denial withdraws same-Host suggestions for the query. A Session reference preparation failure after prompt acceptance terminates the agent turn.

Click a file reference in the composer to preview its current contents in the right Sidebar. Quoted paths retain their spaces, and paths resolve in the composer Session. Folder and Session references retain their editing behavior.

Interactive file chips obtain `useContextMenu` from their Session Slot and receive path resolution through the file-reference registration. Paths resolve against the live workspace root when the gesture begins; the Session’s working directory does not change reference meaning. Display-only chips install no context-menu handlers, and no Markdown provider is needed.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The source keeps candidate encoding internal to the registration effect: the `/client` export is the plugin body (`apply`/`inject`) only.

### Candidate flow

For a mixed query the browser publishes matches from its current catalog and runs `fileReferences/list` and `sessionReferenceResolver/candidates` in parallel. The menu groups files, direct subagents, then other Sessions. It excludes archived Sessions and uses the full Session id for identity. Direct subagents match by task, name or id. Ordinary Sessions also match by title and directory. A successful resolver reply replaces same-Host matches even when empty. Relative time uses the list’s `updatedAt` or the creation time of an unlisted candidate. Drilled directories provide breadcrumbs back to each parent.

The optional Client session policy is resolved once per candidate request through `ctx.bail('reference/search-policy', { kind: 'session', query, owner, limit })` with a stable `owner` for this plugin instance. It receives `SessionSearchFields` for each eligible catalog or resolved candidate (`title` only for a real title, `rankText` with `displayTitle`, and native `fuzzy` and `substring` fields), and `match` returns `{ skipped, rank, score? }` or `undefined` to exclude. A claiming policy replaces native title matching for the request; a listener or `match` failure logs a fixed warning without the query text and falls back to the native index. Existing ordering by `skipped`, title rank, recency, Host and workspace stays in place, with descending `score` breaking remaining ties before the stable input order; a successful empty Host reply still clears same-Host previews.

The optional `ctx.zenSessionTargets` service refreshes the Host list, supplies searchable names with `hostLabel`, and resolves a selected address relative to the composer with `locate`. Extending a token reuses the refresh while filtering the live catalog.

Candidate requests require an existing retained Client Session and share one temporary `referenceCandidates` reference. Both discovery calls wait for that Session's initial history open to succeed; an unretained Session or failed open prevents both RPCs. The candidate request's cancellation signal covers the history wait and both calls, and the temporary reference is released when the lookup settles.

### Session drops

Each composer registers its card through a `conversation.input.overlay` entry, and a `shell.overlay` entry renders one [`DropZone`](../ui-primitives/README.md#component-catalog) per offered Session through the document portal. Document drag listeners exist only while a composer is registered, and leave with the plugin. At `dragstart` the plugin reads the `application/x-dsh-session` data that a [Session row](../ui-workspace/README.md) sets, measures the registered cards, and offers a card that contains an editable `data-composer-input` and is the topmost element at its own center, not counting drop targets. A card that is off screen, or inside an `inert` or hidden subtree, is not hit. Drop targets are skipped because the right Sidebar's [open target](../ui-subagent/README.md) for the same drag is already rendered when this plugin measures and reaches over the composer while that Sidebar is collapsed, and because a target left by a drag whose end was missed stays until the next mouse move. This plugin's targets stack above the Sidebar's. A drop focuses the draft before inserting, so the edit starts from the draft's retained caret rather than from the page selection. For a same-Host drop the browser formats the mention with the [session-reference grammar](../../context/session-reference/README.md#mention-syntax) from the Session list's row. The Host labels an `@` candidate from its own title projection, so the two labels differ for a Session whose title only the list carries; the mention's URI is the same.

### Serialization

File picks preserve the natural text defined by the shared `@path` grammar, with the absolute path, as the hidden serialized and clipboard form. Session references keep their outbound text verbatim during serialization.

The plugin also registers file and folder matchers with [UserText](../ui-conversation/README.md#sent-user-text) and owns their `conversation.user.text.node` renderers. Each query returns the next complete candidate reference at an original-text offset without file discovery; the shared evaluator resolves overlaps by source position. Both node renderers subscribe to a Session-bound `pathPresence` keyed Hook backed by `workspaceFiles/stat`: a stat result or a `workspace-file/not-regular-file` failure (a directory, a symbolic link whatever it points to, or another non-regular entry) confirms the path, `workspace-file/not-found` rejects it, and any other failure leaves it unconfirmed for the next subscriber to retry. The plugin owns these answers, keeps one per Session and path, and aborts outstanding stats on disposal; a settling pick records its path as confirmed. Presence does not read the [`file` resource](../../api/workspace-files/README.md) through `useResource`: that provider keeps one Host change subscription open per Session and path while a reader is mounted, and a mention needs a single answer. Interactive file nodes also receive a Session-bound `openFile` injection; navigation failures keep the reference visible and offer a local retry/close dialog. Folder nodes remain labels.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

These pages cover the suggestion machinery, the reference seams, and the input pipeline.

- [ui-input-trigger](../ui-input-trigger/README.md) — the inline suggestion machinery the source registers into.
- [file-reference](../../context/file-reference/README.md) — the `@file` seam and its provider contract.
- [session-reference](../../context/session-reference/README.md) — the `@session` seam and prepared snapshot semantics.
- [Web input machine and slash pipeline](../../../.agents/notes/archived/architecture/2026-07-25-web-input-machine-and-slash-pipeline.md) — how references and commands share the input machine.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through Host-owned providers, which own the file guidance and session snapshot preparation this package's reference selection delegates to them.

#### KV Cache effect

Candidate browsing has no model effect. A selected file or session changes only the new user-message suffix and any Host-prepared session-reference context that follows that message; earlier target history remains unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the reference source cannot help; they are current package constraints.

- **Older Hosts** may omit subagent names from search. A successful empty reply clears temporary same-Host matches.
- **Enhanced reference search is optional** — without a `reference/search-policy` plugin, session and file search match literal and fuzzy text rather than pinyin; without a `reference/candidate-description` listener, rows show no side-chat marker or parent title.
- **No browser-side file scan** — Web completion requires a mounted Host `ctx.fileReferences` provider; the browser cannot fall back to its own filesystem.
- **Sent references do not follow file changes** — a path's confirmed or missing answer lasts for the page load; creating or removing the path later changes how its mentions render only after reload.
- **Hand-typed relative mentions follow the Session's directory** — an `@relative/path` typed by hand, or sent before picks carried absolute paths, is read from the Session's current working directory; after that directory changes it names another file or none.
- **A Session drop needs a visible composer** — while a narrow window shows the Session list as a drawer over the conversation, its mask covers the composers and they offer no target. Targets keep the rectangles measured when the drag starts.
- **Metadata-only Session search** excludes message bodies and full transcripts.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
