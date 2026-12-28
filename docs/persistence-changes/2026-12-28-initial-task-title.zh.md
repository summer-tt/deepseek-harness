---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-28-initial-task-title

[English](2026-12-28-initial-task-title.md) | 中文

## 概述

记录固定标题的 Agent 作者和初始任务自动命名失败状态。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

既有标题仍可读取。可选字段 by 和 automaticFailed 保留原有来源标签。旧版仍识别固定标题，但会拒绝引用非真人任务的自动标题。V4 读取器对标题和模型请求引用的初始任务校验前缀。启用前先升级读取器，回退时保留兼容读取器。

<a id="verification"></a>
## 验证

会话标题 JSONL 持久化测试五项通过，覆盖中断、失败、指定标题和生成完成。V4 关联校验测试接受有标记的输入，拒绝缺失标记或前缀不匹配的引用。

<a id="dev-note"></a>
## 开发备注

无。
