---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-queue-receipts-and-explicit-quotes

English | [中文](2026-12-16-queue-receipts-and-explicit-quotes.zh.md)

## Summary

Records optional quote ranges on text blocks and an optional transfer receipt on an Inbox splice that moves queued input back to its author.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-queue-receipts-and-explicit-quotes
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "b578e06c3762d5ab465f69906da0530c531dcfc83a4fd934bca2fc3e04643a0b"
    decision: same-version
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "6ab070acd2b6bfb7d5fcdcee4bed96f81bfa8ad9d99cd4023b01dacd03c47556"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "7cf235bfd6ccb720ef1de6647c840316e69ed77abeaace69157ebdc8d121e38b"
    decision: same-version
  - root: "event:compaction/summary"
    previous: "2026-09-16-session-format-v4"
    after: "cc279bfdc94535669e90fe05d6eb0112f325c15610469f8a238c77b236f495e5"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "38f590faf72dbb168e23f0d36b3e0504d54f46262af5ecc47ab65a8a8eacd8a5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "7919d29f6a49744217ec726039046f5c846152fd0eb6ce647f043aade3017351"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-10-21-system-section-admissions"
    after: "2fa3e72d127087334e41e90f53d400cf0a10e8233b2759451508fbad40820a89"
    decision: same-version
  - root: "event:team/message/queued"
    previous: "2026-09-16-session-format-v4"
    after: "e4b1cb6e9787a0a970d7ed0b8077cd737fce43967eba03d7a1f370be93925b7c"
    decision: same-version
  - root: "event:tool/ptc-dispatch"
    previous: "2026-10-05-ptc-operation-metadata"
    after: "32adc5746c1676dd33fedaeafe7db698567ee6181acbbb848b2414e843817277"
    decision: same-version
  - root: "event:tool/result"
    previous: "2026-09-16-session-format-v4"
    after: "de6f2b9492909aa611a98a5e157fbbefd7fa3c55cc4f3e6e73e977b9843787a6"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "6c004f4f5c070a53e775b8d565fe1df75ac8a7a783ef1c5a9628705ae02e262e"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

A reader that predates quote ranges sees the same text, including all Markdown prefixes. Without ranges a current reader shows no explicit quotation preview. Both readers apply the same queue splice. An older reader ignores the receipt and cannot retry the transfer from it. A current reader treats an absent receipt as unavailable and never removes a second item to satisfy a receipt lookup. Receipts contain the original content and a digest of the transfer token and are not published in the queue view.

<a id="verification"></a>
## Verification

Keyless Vitest passed all 126 tests in the attachment admission, Agent loop and JSONL writer receipt suites. They cover quote admission, queue mutation and recovery, and the ordering of durable write acknowledgements.

<a id="dev-note"></a>
## Dev Note

None.
