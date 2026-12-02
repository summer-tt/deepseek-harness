---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-pending-queue-events

English | [中文](2026-12-02-pending-queue-events.zh.md)

## Summary

Records next-turn moves and edit holds, cancellations, and commits as required Session events.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-pending-queue-events
baseline: false
changes:
  - root: "event:agent/inbox/queue-edited"
    previous: null
    after: "ca279dc6e600465abef3823c003da3efd313d57339e942dba7376ff4878caa05"
    decision: same-version
  - root: "event:agent/inbox/queue-moved"
    previous: null
    after: "9afc852cfb48da635fb3a3b02ed0ecec702c96859b4c2d33259ee116e9dcd883"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

V4 readers that predate these events refuse affected Session logs on read and before write or repair because their accepted event type set lacks both non-ignorable discriminator names. Their JSONL diagnostic identifies the unknown type and points to a newer Harness. Earlier V4 logs retain their original inbox splice semantics. The current reader accepts mixed splices and queue changes in the same V4 log.

<a id="verification"></a>
## Verification

The installed 0.2.2-rc.5 reader refused both event types in read and write paths and preserved the JSONL bytes. Focused inbox, input lifecycle, resume, consumed-work, JSONL admission, and archive suites passed (145 tests). A separate checkpoint test compared full replay with missing, obsolete, and current checkpoint paths.

<a id="dev-note"></a>
## Dev Note

None.
