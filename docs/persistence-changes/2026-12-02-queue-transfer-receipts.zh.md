---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-02-queue-transfer-receipts

[English](2026-12-02-queue-transfer-receipts.md) | 中文

## 概述

普通提示词从下一轮队列转入草稿时，在现有 inbox splice 上记录可选的转移凭据。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

队列顺序和成员继续由原有 splice 坐标和既有事件类型决定。较早的 V4 读取器使用相同坐标重排、删除并保留这一可选字段，仍可继续追加 V4 事件。当前读取器接受没有凭据的历史 splice。凭据不会进入模型输入，也不引入原入队事件以外的附件引用。

<a id="verification"></a>
## 验证

已安装的 `v0.2.2-rc.5` V4 JSONL 读取器打开含移动和转移的日志，完整读出凭据，按原顺序恢复队列，并在保留原始字节的情况下追加事件。Core 和 Host 定向测试覆盖当前读取器重启、checkpoint 后缀回放，以及按顺序恢复图文。

<a id="dev-note"></a>
## 开发备注

无。
