---
kind: upgrade-guide
description: "Older Harness versions refuse Session logs that contain durable queue moves or edits."
---

# Session logs with queue moves or edits

English | [中文](guide.zh.md)

## Change

Beginning a queue edit or changing the order of pending prompts records a required event in the Session log. Older Harness versions refuse a log containing `agent/inbox/queue-moved` or `agent/inbox/queue-edited`. Existing logs without these events remain readable.

## Migration

1. Upgrade each Harness installation that opens the affected Session before reopening it. Keep the Session log intact.
2. Open the Session with the updated Harness and verify that its pending prompts appear in queue order. If the reader reports an unknown queue event, check the version of the Harness serving that Session.

See the [persistence compatibility record](../../../persistence-changes/2026-12-02-pending-queue-events.md) for reader behavior.
