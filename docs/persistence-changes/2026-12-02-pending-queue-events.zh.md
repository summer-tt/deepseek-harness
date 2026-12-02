---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-02-pending-queue-events

[English](2026-12-02-pending-queue-events.md) | 中文

## 概述

将下一轮队列的移动、暂停编辑、取消和提交记录为必须读取的 Session 事件。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

较早的 V4 读取器在读取受影响的 Session 日志时拒绝打开，并在写入或修复之前拒绝操作，因为其事件类型集合不包含这两个不可忽略的事件类型。其 JSONL 诊断给出未知类型，并提示使用较新的 Harness。已有的 V4 日志保留原有的 inbox splice 语义。当前读取器接受同一份 V4 日志中的普通 splice 和新队列变更。

<a id="verification"></a>
## 验证

已安装的 0.2.2-rc.5 读取器在读写路径拒绝这两种事件，JSONL 原字节均保持不变。inbox、输入生命周期、恢复、工作结算、JSONL 准入及归档套件共通过 145 项测试。另有 checkpoint 测试对比缺失、旧版本及当前版本 checkpoint 路径和完整回放的结果。

<a id="dev-note"></a>
## 开发备注

无。
