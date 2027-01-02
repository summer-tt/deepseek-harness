---
kind: upgrade-guide
description: 归档当前会话后，主视图默认不再打开上一个对话。
---

# 归档会话后继续自动返回上一个对话

[English](guide.md) | 中文

## 变更

此前，使用此 fork 的 Web 和 Desktop 用户归档当前会话后，会自动返回同一窗口中上一次访问且仍可打开的对话。现在主视图默认清空选择。已将 `resumeAfterArchive` 设为 `true` 的 profile 会保留自动返回行为。

## 迁移

1. 要为 Host 所有者保留自动返回行为，打开对应 profile 的 `cordis.patch.yml`。在已有的 `ui-workspace` 配置项中将 `config.resumeAfterArchive` 设为 `true`，保留其他设置。如果没有该配置项，添加以下内容。

   ```yaml
   - id: ui-workspace
     config:
       resumeAfterArchive: true
   ```

2. 加载配置后，在同一窗口中依次打开两个对话。归档第二个对话，确认主视图重新打开第一个对话。
