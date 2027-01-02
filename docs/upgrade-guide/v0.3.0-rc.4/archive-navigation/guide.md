---
kind: upgrade-guide
description: Archiving the current Session no longer opens the previous conversation by default.
---

# Keep automatic return after archiving a Session

English | [中文](guide.zh.md)

## Change

Web and Desktop users of this fork previously returned to the last accessible conversation in the same window after archiving the current Session. The default now clears the selection. Profiles that already set `resumeAfterArchive` to `true` keep automatic return.

## Migration

1. To keep automatic return for the Host owner, open the profile's `cordis.patch.yml`. Set `config.resumeAfterArchive` to `true` on the existing `ui-workspace` row, preserving its other settings. If the row is absent, add it.

   ```yaml
   - id: ui-workspace
     config:
       resumeAfterArchive: true
   ```

2. After the profile loads, open two conversations in the same window. Archive the second and confirm that the first reopens.
