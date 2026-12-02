---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-queue-transfer-receipts

English | [中文](2026-12-02-queue-transfer-receipts.zh.md)

## Summary

Records an optional receipt on the existing next-turn inbox splice that transfers an ordinary prompt into a draft.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-queue-transfer-receipts
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-27-retry-control-input"
    after: "dbb6fb341abfc52eae07e7b871e0d68441e2ec09c8cf24508d4171c1da7be85f"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The original splice coordinates and required event type still determine pending queue order and membership. Earlier V4 readers apply the same permutations and deletions, preserve the optional receipt payload, and can continue appending V4 events. Current readers accept historical splices without receipts. A receipt is never model input. The same field carries no extra attachment references beyond the original enqueue event.

<a id="verification"></a>
## Verification

The installed 0bff24882a87 V4 JSONL reader opened a mixed log with a move and transfer, read the exact receipt, applied its splice to the same queue order, and appended without changing original bytes. Focused Core and Host suites passed 148 tests, including a new-reader JSONL restart, checkpoint suffix replay, and ordered text/image recovery.

<a id="dev-note"></a>
## Dev Note

None.
