---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-explicit-message-quotes

[English](2026-12-15-explicit-message-quotes.md) | 中文

## 概述

文本块可以记录用户主动引用的片段。quoteRanges 的每一项用左闭右开的 UTF-16 区间标记块内正文，包含 Markdown 行前缀。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-explicit-message-quotes
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-02-queue-transfer-receipts"
    after: "dd82baaa41908539602803992a85354dde7e6821bbc982c32010f988bf399fbd"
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
    previous: "2026-10-27-retry-control-input"
    after: "d744efa5c59c43d0c7deac0a88ec10cd51743a99cbfc7151f09a6233987d4d68"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-10-27-retry-control-input"
    after: "65c5cc9c152f72296a1ded8f0c327ee3e973b9d5ffd272dffc99d7f3d5377b2b"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-09-16-session-format-v4"
    after: "0e4e0640557dc4c7108fb33afb97423d3d08b2193458a738b770b448cf731cf1"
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
    previous: "2026-10-27-retry-control-input"
    after: "e4e5e374cfb7a64d675f281890e3e3f259ff84ccf36135282944aafe10952f34"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

该字段可选。新版本打开旧消息时显示完整原文，不根据行首大于号推断选区。旧版本可以忽略区间，继续使用相同的 Markdown 正文。只有用户提示词写入该字段。其他事件共用文本块类型，内容保持不变。

<a id="verification"></a>
## 验证

附件准入测试覆盖有序区间和无效区间。会话引用的 Loader 测试覆盖链接替换和回放，DeepSeek 序列化测试确认服务商只收到原文。

<a id="dev-note"></a>
## 开发备注

无。
