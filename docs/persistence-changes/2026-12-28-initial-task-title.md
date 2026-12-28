---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-initial-task-title

English | [中文](2026-12-28-initial-task-title.zh.md)

## Summary

Record the Agent author of a pinned title and terminal automatic task naming failures.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-initial-task-title
baseline: false
changes:
  - root: "event:session/title"
    previous: "2026-09-11-initial"
    after: "eba2b9d274d95c9be2de9f7b94386f5efa75758338a93bc145ed5f3164f7b38d"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing titles remain valid. The optional by and automaticFailed fields preserve the existing source tags. Older readers keep explicit titles pinned but reject generated titles that cite non-human tasks. The V4 reader validates the marked task prefix on both title and model request references. Upgrade readers before enabling task titles and retain a compatible reader on rollback.

<a id="verification"></a>
## Verification

The session-title JSONL persistence suite passed all five cases including interrupted generation, failure, explicit pin and completion. The V4 relationships suite accepted marked inputs and rejected mismatched or missing markers.

<a id="dev-note"></a>
## Dev Note

None.
