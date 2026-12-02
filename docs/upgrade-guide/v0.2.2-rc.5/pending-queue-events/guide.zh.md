---
kind: upgrade-guide
description: "较早的 Harness 版本会拒绝含持久化队列移动或编辑事件的 Session 日志。"
---

# 含队列移动或编辑事件的 Session 日志

[English](guide.md) | 中文

## 变更

开始编辑队列项或调整待处理提示词的顺序时，Harness 会在 Session 日志中记录必读事件。较早的 Harness 版本会拒绝含 `agent/inbox/queue-moved` 或 `agent/inbox/queue-edited` 的日志。没有这些事件的现有日志仍可读取。

## 迁移

1. 重新打开受影响的 Session 前，升级所有会读取该 Session 的 Harness 实例。保留完整 Session 日志。
2. 用升级后的 Harness 打开 Session，确认待处理提示词按队列顺序显示。如果读取器报告未知队列事件，请检查提供该 Session 的 Harness 版本。

有关读取行为，见[持久化兼容性记录](../../../persistence-changes/2026-12-02-pending-queue-events.zh.md)。
