---
description: "Multilingual fuzzy search index for maintainers adding a search box or filter over an in-memory list."
kind: "package-library"
---

# dsh-util-text-search

English | [中文](README.zh.md)

## Summary

One search index for every in-memory search list in the Web client and for Host lists that feed it, such as `@` Session candidates. It implements the [client search rule](../../client/AGENTS.md#search-and-filter): results display in the current locale, matching covers every declared language and every field a user can identify an item by, and matching is fuzzy. Name matching uses [fuzzysort](https://github.com/farzher/fuzzysort), pinned to an exact version. The package also declares the optional [`reference/search-policy`](#reference-search-policies) extension that reference sources call to add matching such as pinyin; the default index uses no pronunciation dictionary.

## Table of Contents

- [Use this package](#use-this-package)
- [API](#api)
- [Reference search policies](#reference-search-policies)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

It is a **library, not a service or plugin**: no `ctx` and registers nothing. The caller owns each index; browser bundles inline it.

```ts
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import { localizedValues, TextSearchIndex, type SearchKeys } from '@deepseek-ai/dsh-util-text-search'

interface Row { readonly id: string; readonly meta?: { readonly title?: LocalizedText; readonly description?: LocalizedText } }
const keys = (row: Row): SearchKeys => ({
  fuzzy: [row.id, ...localizedValues(row.meta?.title)],
  substring: localizedValues(row.meta?.description),
})

const rows: readonly Row[] = [{ id: 'plugin-filter', meta: { title: { en: 'Plugin filter', zh: '插件筛选' } } }]
const index = new TextSearchIndex(rows, keys)
const shown = index.search('筛选')

const next = index.update([...rows, { id: 'session-search' }], keys)
```

Build the index when the list changes and call `search` on every keystroke; a React component builds it in `useMemo` over the list. When the list changes often, as the sidebar's Session list does while replies run, keep the previous index and call `update` with the complete new list. Put short identifying text (names, titles, labels, readable ids) in `fuzzy` and longer text or opaque ids (descriptions, prompts, paths, UUIDs) in `substring`. Pass every language of a localized value, not the resolved display string.

-----

<a id="api"></a>
## API

`index.searchTitles(query)` is the title-discovery form of `search`: it matches through `fuzzy` and `substring` keys and returns each match with a `skipped` flag so callers can place weaker hits last before limiting. An index explicitly given `pinyinSearch` and `pinyin` keys keeps the spelling tiers: for terms of at least four letters it also tries whole syllables and English words in order, allowing gaps and a partial final token. For example, `xiumianyich` matches `休眠后 DSH 会话重连异常` and `dshjiaofu` matches `DSH 交付`; initials must remain consecutive. Reference search does not enable those keys by default.

`createTitleRanker(query)` ranks matched titles for one query: it ignores spaces and orders exact matches, prefixes, contiguous phrases, ordered terms, unordered terms and remaining hits. Other lists keep the index order.

| Export | Role |
|---|---|
| `new TextSearchIndex(items, keys)` | Calls `keys` once per item and prepares every key string. The index holds `items` by reference; callers must not mutate the list or its items. |
| `index.search(query)` | Returns the build list itself for a blank query. Otherwise splits the query on whitespace, keeps the items where every term matches some key, and orders them by total score, then build order. |
| `index.searchTitles(query)` | Returns `{ item, skipped }` matches in score order for a title-ranked caller; a blank query returns every item with `skipped: false`. |
| `index.update(items, keys)` | Returns a new index over the complete new list; additions, removals, reorders, and changed keys are all expressed by that list. Key strings this index already prepared are reused, strings no item uses any more are dropped, and this index stays valid. |
| `localizedValues(text)` | Every language of a `LocalizedText`; `[]` for `undefined`. |
| `SearchKeys` | `{ fuzzy?, substring?, pinyin? }` ignores missing and empty values; `pinyin` is opt-in and requires a converter passed to the index. |
| `new TextSearchIndex(items, keys, pinyinSearch)` | Enables `pinyin` fields for this index and its updates. Retained for callers that opt in; reference sources use the policy event instead. |
| `preparePinyin(text)` and `matchPinyin(key, query)` | Prepare Chinese names and match them independently of the index. Retained for explicit callers, such as custom path ranking. |
| `matchSessionCandidates(items, policy, fields)` | Converts policy matches to `SessionSearchHit<T>` in input order, normalizing omitted scores to `0`. |
| `isFileSearchPolicy(policy)` and `isSessionSearchPolicy(policy)` | Narrow a policy returned by a listener to file scoring or session matching. |

Matching rules:

- Both key kinds and the query are compared after NFKC normalization, removal of Latin-style diacritics (U+0300–U+036F) and letter strokes, and lowercasing, so `web` matches `ＷＥＢ` and `lodz` matches `Łódź`. Marks that change a letter in other scripts, such as kana voicing, stay. A query term made only of removed marks is ignored.
- A **`fuzzy`** key matches when the term is a substring of it, or a fuzzysort subsequence of it that starts at a word start (after a separator, at a camel-case hump, or at any CJK character), so `cpt` matches `compact` but `fab` does not match `Refactor build`.
- A **`substring`** key matches only when the term is a contiguous substring. A subsequence scattered across a sentence does not count, so `invoice` does not match an unrelated task prompt.
- With explicit pinyin keys, a term of at least two letters matches at a syllable boundary, ignoring case. The final syllable can be incomplete. Consecutive initials also match. Use `v` for `ü`. The dictionary chooses a reading for each phrase.
- A `fuzzy` prefix ranks first, followed by a `fuzzy` substring, a fuzzy subsequence and a `substring` hit. An index with pinyin keys ranks full-pinyin matches between a `fuzzy` substring and a fuzzy subsequence, and pinyin initials last. Ties keep the build order.

<a id="reference-search-policies"></a>
## Reference search policies

Reference sources accept an optional synchronous policy through the Cordis `reference/search-policy` bail event. A source calls `ctx.bail('reference/search-policy', request)` once per query, after its own visibility, eligibility and authorization checks and before matching and limiting; the first listener that returns a policy claims the query, `undefined` continues, and an unclaimed query keeps native search. Host and Client each call the event on their own context, so a policy registers with the context that owns the source; the contract uses no process-wide state and no cross-plugin import.

`ReferenceSearchPolicyRequest` carries `kind: ReferenceSearchKind` (`'workspace' | 'directory' | 'external' | 'session' | 'draft-title'`), the `query` text (a directory query passes its trailing segment), a stable empty `owner` object that isolates policy caches per index or directory, and the cache capacity `limit`. A listener returns a `FileSearchPolicy` or `SessionSearchPolicy`:

| Export | Contract |
|---|---|
| `FileSearchPolicy` | `score(name)` returns an optional extra score for a visible workspace-relative path (`workspace`) or directory entry name (`directory`); `undefined` adds no match. The source ranks by the larger of its native score and the returned score. |
| `SessionSearchPolicy` | `match(fields)` receives `SessionSearchFields` and returns `SessionSearchMatch` `{ skipped, rank, score? }`, or `undefined` to exclude the candidate. `score` is the summed term score and defaults to zero. |
| `SessionSearchFields` | `title` appears only for a real title eligible for spelling search; `rankText` is the literal display text a title ranker may use, including a fallback label; `fuzzy` and `substring` carry the native fields. |
| `ReferenceSearchPolicyResolver` | A synchronous callback returning a `ReferenceSearchPolicy` or `undefined`, accepted by `LocalFileReferenceService.createWorkspaceSearch` for draft searches. |

`matchSessionCandidates(items, policy, fields)` converts policy matches to `SessionSearchHit<T>` values (`item`, `skipped`, `rank`, and `score` with omitted scores normalized to `0`) in input order, and `isFileSearchPolicy` or `isSessionSearchPolicy` narrows a policy returned by a listener. Sources keep ownership of visibility, exclusions, authorization, candidate identity, limits, tie-breaking and insertion; a policy returns match data and never constructs candidates. A policy failure falls back to the source's native search for the whole query while cancellation and permission errors propagate, and diagnostics omit the query text. This package ships no policy: enhanced reference matching such as pinyin is an optional plugin registered on this event, and reference search works without installing one.

<a id="model-experience"></a>
## Model Experience

None, as the package filters caller-owned lists for search boxes and registers nothing model-facing.

#### KV Cache effect

None; consumers own any request content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No typo tolerance** — a transposed or wrong letter (`pluign`) does not match; fuzzysort matches subsequences only.
- **Dictionary copy matches one language** — client locale dictionaries resolve only the active language through `t()`, so lists whose labels come from them, such as built-in `/` commands and shortcut names, match those labels only in the current language. Their names still match in every language.
- **Plugin market and reference search are separate** — the plugin market keeps its MiniSearch index on the Host, and reference sources keep their own path or title ranking plus optional `reference/search-policy` scoring; both serve larger lists than this package targets.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

fuzzysort is pinned to an exact version because its scores order every search list; an upgrade changes visible ordering and must update the affected tests together.

</details>
