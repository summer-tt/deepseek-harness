---
description: "Set the per-session and total limits for the Web or Desktop session history cache."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-session-cache

English | [中文](README.zh.md)

## Summary

Open **Session history cache** in **Plugins** to set how much history the app keeps for inactive sessions. On Web, local and remote sessions share the total limit of each browser page, and saving updates open pages that can read the settings. On Desktop, all windows in the same app and profile share one cache of confirmed session history.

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

**Per-session limit (MiB)** limits one session’s share of the cache. On Web, **Page total limit (MiB)** caps retained history and reading positions combined on each page. On Desktop, the per-session limit and **Shared total limit (MiB)** both apply to the shared history cache, and each window keeps its own reading positions. Both fields take positive whole numbers. Clear a field and save to restore its deployment default. If saving fails, the form keeps your edits for you to review.

On Web, **Current window cache usage** includes retained history and reading positions. On Desktop, **Shared cache usage** estimates the weight of shared history. Both show the remaining and total budget. The chart orders sessions by estimated weight and colors them by local or remote Host. Hover over, focus, or tap a segment to see the session name and its estimated weight. Use Tab or the arrow keys to reach small segments.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

The client plugin watches the shared `session-controller` settings and forwards a complete accepted budget to the Session Controller. Desktop includes the revision of the same accepted settings document so the shared cache can order budgets sent by different windows. The editor requires access to read the settings, and its controls require access to mutate a writable document.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session Controller](../../api/session-controller/README.md) for cache behavior.
- [Plugins](../ui-plugin-manager/README.md) for the built-in configuration cards.
- [Shared settings](../ui-settings/README.md) for the browser’s accepted settings and mutation queue.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package only sets client-side limits for the inactive session history cache.

#### KV Cache effect

None. The limits apply to the client’s history cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Settings access**. The browser uses the Session Controller’s initial limits until it can read a valid configuration. If the settings later become unavailable, the page keeps its last applied budget.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
