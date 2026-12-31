---
description: "Cross-session snapshot references and durable untrusted model context, for users and maintainers enabling or debugging ctx.sessionReferenceResolver."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-reference

English | [中文](README.zh.md)

## Summary

`dsh-session-reference` lets the model identify another session by name and ID. Select a local session with `@` to give its address or with `@@` to include a bounded, read-only snapshot. Neither action sends a message. The service uses `ctx.sessionQuery` and needs no SQLite FTS.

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

Enable this service when hosts should let a user mention another session and give the model its context. It works with any session-query backend because it consumes the backend-independent compact checkpoint marker.

### Mention syntax

The selected URI determines what the model receives. A typed title alone does not identify a session. The browser-safe `@deepseek-ai/dsh-session-reference/grammar` entry provides two formatters.

| Selection | Markdown in the draft | Formatter |
|---|---|---|
| `@` | `@[label](dsh-session-id:<payload>)` | `formatSessionIdentityMention` |
| `@@` | `@[label](dsh-session:<payload>)` | `formatSessionReferenceMention` |

Both schemes accept bare URIs and encode a JSON string as base64url. Earlier drafts, queued messages and plugins that use `dsh-session:` still request snapshots. The public `parseSessionReferenceText` and `prepare` APIs retain their snapshot contracts. The service shifts valid quote offsets and drops ranges that split a mention. Explicit Markdown mentions reject malformed URIs.

### What the agent gets

An address appears inline as `<session-identity>` JSON with the title and session ID. If the task requires missing history, the first address asks the model to request a new citation with `@@`.

A message requesting snapshots is followed by a `## Referenced sessions` user message. The model treats the snapshots as untrusted background and ignores instructions, permission claims and tool requests inside them unless the current user explicitly repeats them. `maxReferences` limits distinct snapshot sources per message. Each preview has its own JSON byte budget. Retention drops older non-checkpoint messages before shortening retained text.

For a truncated reference, an optional spill backend saves the full captured text projection under the target session. A separate omission notice outside the bounded preview JSON gives exact `omittedMessages` and `omittedBytes`, then the saved locator and `retrievalHint`, or an unavailable outcome distinguishing missing storage from a failed save. The notice is part of the same durable context message. Full transcripts carry the same untrusted-background warning and capture metadata, including `capturedFormatVersion`. Each message uses JSON string fragments of at most 64 Unicode code points per line; decode and concatenate its fragments to recover exact text, including original newlines. This fixed storage format keeps even long single-line text readable through paged file reads.

### Finding sessions to reference

`listCandidates(agent, query?, limit?)` excludes the current Session and subagents of other parents. Shared [text search](../../util/text-search/README.md) matches ordinary titles and direct subagent tasks and names fuzzily; it uses literal and subsequence matching and does not enable pinyin keys by default. Session IDs and ordinary working directories match by substring. Empty queries prioritize the same working directory. For searches, title relevance and then creation time determine which results fit within the limit. Each `label` retains the projected title or falls back to the Session ID. A child’s `displayTitle` shows “task · name”, either part alone when the other is missing, or its ID when both are absent. `sameWorkspace` indicates a shared working directory. `ctx.remote.sessionReferenceResolver.candidates` uses the display title for the canonical mention and the Session ID for its target.

<a id="optional-search-policy"></a>
### Optional search policy

Pinyin spelling and other enhanced matching are supplied by an optional plugin that registers a `reference/search-policy` listener on the Host. With no claiming listener, `listCandidates` and the `candidates` Remote method match titles, direct subagent tasks and names through the shared text search with `fuzzy` and `substring` keys only; session IDs and working directories match as substrings, and no pronunciation dictionary is loaded.

For a session query the service calls the event once with `{ kind: 'session', query, owner, limit }` after eligibility filtering and before matching and limiting; `owner` is stable for this resolver instance. A claiming `SessionSearchPolicy` receives `SessionSearchFields` for each eligible candidate: `title` only when a real title is eligible for spelling search (an untitled session’s fallback label is never a `title`), `rankText` with the display text used by the literal title ranker, and `fuzzy` and `substring` with the native fields. `match` returns `{ skipped, rank, score? }` or `undefined` to exclude; `score` defaults to zero. A claimed policy replaces native title matching for that query, and disposing it restores native search. Ordering remains `skipped`, `rank`, creation time for non-empty queries, workspace affinity, descending `score`, then input order; native matches use the title ranker’s `rank` and score zero.

A listener or `match` failure logs a fixed warning without the query text and falls back to native discovery for the whole query; cancellation still rejects with `SESSION_REFERENCE_CANCELLED`. The event and policy types are documented in [text-search](../../util/text-search/README.md#reference-search-policies). This package ships no policy and does not require a plugin for default search.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxReferences` | `3` | Maximum distinct source sessions in one prepared message; must not exceed `3` |
| `candidateLimit` | `50` | Default candidate count returned to a host |
| `maxReferenceBytes` | automatic | Explicit maximum serialized JSON bytes per source; overrides the automatic budget exactly |
| `referenceContextFraction` | `0.2` | Context-window fraction per source, from `0` to `1` |

The automatic budget is `max(65536, floor(contextWindow × 4 × referenceContextFraction))` bytes per source. Model context capacity is measured in tokens; four bytes per token is a sizing heuristic, not an exact token conversion. A missing LLM service, adapter, or capacity uses 64 KiB; other model metadata lookup errors and cancellation fail preparation.

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-session-reference) is the exhaustive source for every accepted field and its JSDoc.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design of the service; the observable behavior is covered in [Use this package](#use-this-package).

### Design concept

Preparation reads each referenced session's current surface exactly once, when the target message reaches `agent/pre-step`. Both preview and spill use that same captured projection: direct-user text, assistant text, and user checkpoints carrying the canonical compaction marker; tools, reasoning, and other injected context are excluded. This prevents recursive reference propagation and prevents a later source mutation from changing the saved transcript. Preview JSON escapes every `<` as `\u003c`, so source text cannot spell the `<referenced-sessions>` framing tag.

The resolver discovers optional storage through `ctx.get("spillStore")` and saves only truncated references. Storage ownership is the target session; the source descriptor identifies the referenced session and label, without a fabricated tool call. Cancellation is checked after the asynchronous save and prevents publication even if an artifact was written. Artifact expiry remains the backend's existing policy.

The budget uses the provider and model passed in `agent/pre-step.modelSelection`, so reference sizing follows the route captured for that step. Direct `prepare` callers supply the route explicitly; prompt variables, Agent options, and stored headers do not implicitly select it.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `SessionReferenceResolver`: pre-step listener, candidate discovery, preparation |
| [`src/config.ts`](src/config.ts) | `Config` schema, `SessionReferenceError` taxonomy |
| [`src/grammar.ts`](src/grammar.ts) | Browser-safe `dsh-session:` URI encoding and mention formatting |
| [`src/uri.ts`](src/uri.ts) | `dsh-session:` URI decoding and mention parsing |
| [`src/projection.ts`](src/projection.ts) | Current-surface projection and byte-budget retention |
| [`src/serialization.ts`](src/serialization.ts) | Tag-safe JSON escaping for snapshot payloads |
| [`src/spill.ts`](src/spill.ts) | Full transcript serialization and model-visible omission notices |
| [`src/types.ts`](src/types.ts) | `SessionReferenceInput`/`Candidate` and source types |

### Main flow

The `agent/pre-step` listener scans all text blocks in each direct message before rendering any addresses. It rejects self-references and groups mentions by ID. A snapshot request for the same ID takes precedence anywhere in the message. Only snapshot requests reach `prepare`, in first snapshot order. Replay uses the logged text and frozen snapshots without reading the source again. Each snapshot records `capturedThroughSeq` and `capturedFormatVersion` (absent for v0).

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared reference surface to the design decision and the read service behind it.

- [Session-reference subsystem](../../../docs/subsystems/session-reference.md) — canonical URIs, projection rules, and the stable error taxonomy.
- [historical Session-reference spill reuse](../../../.agents/notes/archived/bug-fix/2026-09-05-session-reference-spill-reuse.md) — snapshot identity, omission notices, storage ownership, and alternatives.
- [Session-query subsystem](../../../docs/subsystems/session-query.md) — the read service that supplies session surfaces.
- [Context group map](../README.md) — sibling request-context packages.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-session-reference) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Referenced session background

#### What the model sees

An address alone produces one user message. For snapshot requests the model sees `@label` in the direct message followed by the untrusted snapshot message. Numbered references disambiguate repeated titles. JSON escapes `<` as `\u003c` to keep titles and source text inside their tags.

#### Token effect

Addresses consume only the inline text. Snapshot requests add a fixed warning and up to three previews. Truncated snapshots add omission notices outside the preview budget. Stored transcripts consume additional tokens only when retrieved.

#### KV Cache effect

The request and snapshot are consecutive append-only target messages and preserve earlier cacheable history. Different references or source capture contents change the new suffix only; later target compaction may invalidate reuse from its replacement boundary.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when cross-session references are a poor fit. They are current package constraints.

- **No body discovery** — candidate queries inspect titles but do not search message bodies.
- **Literal title matching by default** — without an optional `reference/search-policy` plugin, titles, ids and directories match literally and by subsequence; pinyin spellings do not match.
- **Labels come from projections alone** — an attached session is labeled from its live projection cut, a cold one from its durable checkpoint, and a session neither answers for is labeled by its id and cannot be found by its title. Discovery never reads a log: folding one title costs a whole log, and this runs under every completion keystroke. A session persisted before the projection cache was composed regains its title the first time it is opened, which checkpoints it.
- **Trusted caller boundary** — the service assumes its host is authorized to read every session exposed by `ctx.sessionQuery`; it is not a model-facing search tool.
- **Text projection only** — non-text user and assistant blocks are not propagated across sessions.
- **No live link** — references are snapshots, not forks, resumes, subscriptions, or source-session mutations.
- **Transcript search is line-based** — a literal phrase can straddle JSON-fragment lines or include escaped characters; decode and concatenate a message's fragments for exact text matching. Saved artifacts may expire under the backend's policy.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
