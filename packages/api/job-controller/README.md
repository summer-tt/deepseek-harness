---
description: "Stream job metadata for one or more sessions, observe retained output and stop a job from the browser."
kind: "package-reference"
---
# Job Controller

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-api-job-controller` owns the Host `ctx.jobController` service and the generated Client `ctx.remote.job` namespace. `job.list` and `job.listMany` mirror job metadata for one or more sessions. `job.follow` delivers one job's retained output from an absolute byte offset. `job.kill` stops a job on a human's behalf. The Client's `ctx.jobs` service shares subscriptions across viewers. Observation leaves the model's output cursor and completion notices untouched.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Host controller requires the live Agent registry and the job registry (`dsh-jobs-local` in the shipped compositions) and fails to load without them. `job.list({ sessionId })` yields the session's visible set — its own jobs plus every unowned job — once on open and again after each coalesced burst of lifecycle commits (registration, progress, stopping, settlement, removal); output appends never refresh the roster, since a settled projection already carries the final byte count. `job.follow({ sessionId?, jobId, from? })` passes `sessionId` to registry `get` and `readAt` — an unowned job needs no session — and yields one `opened` anchor carrying the job projection, coalesced `output` frames, then one terminal `status` once the job has settled and its ring is drained, after which the stream closes normally; a removal announced mid-stream (the owner's teardown) closes it with the removed job's terminal projection. Both reads are non-consuming: the model's `job_output` cursor and notice state never observe them.

`job.kill({ sessionId, jobId })` cancels one job the session can see with the reason `cancelled by the user`, which the registry merges into the killed job's detail. It is not a kill the model requested — `dsh-tool-jobs` withholds a notice only for the model's own `job_kill` and for settlements a live wait collected — so the owning agent's completion notice stays due, reason included, and a shell tool still waiting on that job reads the reason as `[stopped: cancelled by the user]` in its own result. It answers `{ outcome: 'requested' }` or `{ outcome: 'already-finished' }` and rejects an id the session cannot see as `job/not-found`; the registry's owner fence is the only access rule, so a child session's own jobs are killable from its list like any other.

The Client entry installs `ctx.jobs` (`IJobs`), backed by the package-internal `ClientJobsModel`. `kill(sessionId, jobId)` forwards to `job.kill` and returns the Remote result for the caller's admission verdict. `watchRows(sessionId)` keeps one roster stream open per watched session however many viewers hold it and drops the rows after the last release; a reconnect's first frame is already the whole truth. `observe(sessionId, jobId)` opens one Gateway stream per job however many viewers expand it, keeps a bounded render tail per job with `gapBefore` marking eviction or resume gaps, closes the view on the terminal frame or records a stream failure on it, and drops the view after the last viewer releases. The plugin resolves the Gateway stream factory and the `job` namespace while its own context is current, because stream (re)opens run on caller stacks whose dynamic context has not declared `remote.job`.

`job.listMany({ sessionIds })` accepts 1–4096 distinct sessions on one Host. The Gateway checks every requested session. The Host subscribes before the initial scan and replaces the whole snapshot after coalesced lifecycle changes. An idle session can still own a running or stopping job. A non-owner receives only owned jobs and loses the stream if a subsequent access check fails.

`ctx.jobs.watchRowsMany(sessionIds)` shares one stream for the same set of ids, suspends covered single watches and restores them after release. The first snapshot after a reconnect replaces all prior rows. Read `state.getSnapshot().rowStates` by session id. `loading` awaits a snapshot, `ready` with no rows means empty, and `error` clears stale data. Capacity and offline errors retry with backoff. Only an explicit `gateway/method-not-found` or an older relay's `remote-unsupported` on the batch stream yields `unsupported`, so the viewer can switch to a bounded legacy page.

### Config

| Field | Default | Meaning |
|---|---:|---|
| `observeFlushMs` | `100` | Coalescing window after a registry commit before the next rows or output read, in milliseconds |
| `observeMaxFrameBytes` | `65,536` | Soft byte budget per observation output frame; one larger chunk ships whole |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-api-job-controller) is the exhaustive source for accepted fields and their JSDoc.

-----

<a id="model-experience"></a>
## Model Experience

None, as job observation is browser and Host control state; it registers no prompt, tool, or session event. The model's own view of the same work stays with [`dsh-tool-jobs`](../../jobs/tool-jobs/README.md).

#### KV Cache effect

No direct effect; observation reads never touch model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The ring is a best-effort live preview, not a terminal transcript: producers' pull sources are copied per poll round, so two streams' writes inside one poll window land stdout first, and the client concatenates chunks regardless of `channel`.
- Host restarts clear the process-local rings and rosters. Reopened streams read from the new registry.
- Registry reads enforce ownership. Remote access policies can further restrict a caller's actions.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
