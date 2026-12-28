---
description: "基于宿主阅读记录的 Client 会话状态表与 useSessionStatus hook：运行状态、生效的待交互请求，以及连接同一运行中宿主的前端共享的已读、未读提醒。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-status

[English](README.md) | 中文

## 概述

通过同一张前端状态表显示每个会话的运行状态、优先级最高的待交互请求和已读、未读提醒。同一宿主的前端共享手动标记和阅读确认，也能收到所有前端离线期间完成的会话提醒。默认情况下，profile 会保留阅读记录，刷新浏览器或重启宿主后仍可恢复。阅读标记不改变对话历史或模型请求。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Web bundle 中唯一的 `ui-session-status` 行同时加载两个面：宿主阅读服务 `ctx.sessionStatus`，以及在 [`dsh-client-ui-session`](../ui-session/README.zh.md) 之后加载、被 Web 前端列为启动必需入口的前端插件。不加载本包的组合没有状态表，也没有 `useSessionStatus` hook；不含 Web bundle 的 profile 不运行阅读服务。默认情况下，宿主会把阅读记录写入 profile 目录下的 `session-completion-reads.json`。文件保存会话 ID 和创建时间，以及完成事件的位置、时间、轮次、结果、随机标识和阅读标记，不包含消息正文。本包没有独立开关。停止宿主后删除该文件可清除全部阅读记录，会话日志保持不变。

通过会话行菜单**标为已读**或**标为未读**，连接同一宿主的前端会共享结果；操作失败时保留原有提醒并报告失败。正常完成、失败和取消都会产生未读提醒。没有已验证提醒的历史默认为已读。可见且聚焦的主对话会在一个渲染帧后确认已加载的完成内容。缓存预览、旧历史页以及跳转期间的视图不会确认阅读。主视图切换到某个会话（包括刷新页面后恢复主视图）时，会在内容到达后清除其已有的手动提醒。窗口聚焦和在已打开会话中的其他操作都会保留手动未读。未读提醒不表示任务成功，与运行和待交互状态分别显示。

组件通过根 hook `useSessionStatus` 读取状态表。读取 `ctx.uiSession.sessionStatus` 的前端插件需要在 `inject` 列表中加入 `'uiSession'` 和 `'uiSession.sessionStatus'`；否则 Cordis 会拒绝该属性读取。组件调用 `useSessionStatus` 的插件也注入 `'uiSession.sessionStatus'`，使插件随该 hook 一起卸载和重新加载。该成员声明在 ui-session 的 `UiSessionService`（`ctx.uiSession` 的类型）上；标注为 `UiSession` class 的值看不到它。

| 成员 | 用途 |
|---|---|
| `getSnapshot()` / `subscribe(listener)` | 按会话身份索引的状态；状态事实变化前快照保持同一引用，抛错的 listener 会被报告，不会阻止后续 listener |
| `mark(sessionId, unread)` | 把会话标为已读或未读；阅读状态未同步或宿主拒绝标记时拒绝 |
| `readingReady` | 是否已取得当前宿主的阅读基线 |
| `setReadingView(binding, epoch, active)` | 登记主对话及其已渲染的历史版本。替换或卸载视图时调用返回的清理函数。 |

每个 `SessionStatus` 有四个字段：

| 字段 | 来源 |
|---|---|
| `running` | 宿主会话列表基线和本地直接 `api-session/status` 事件；两者都未建立之前为缺省。中继会话只从 Controller 已授权的列表行获取运行态；中继快照伴随事件与直接中继状态事件会被忽略。Subagent 目录行和已保留子会话的 fallback 行仅通过其列表行上宿主证实的 `agentAvailable` 建立或替换运行态；显示 fallback 不会。撤权会话离开列表时会丢弃缓存的运行态。 |
| `pendingInteraction` | `ctx.uiSession.pendingInteractions` 为该会话发布的同一个对象。领域插件通过 `ctx.uiSession.registerPendingInteraction(precedence)` 登记请求。 |
| `completionUnread` | 宿主记录带有手动未读标记，或最近完成的轮次超过已读位置。可见且聚焦的主对话显示当前历史版本时，会隐藏后一种提醒。 |
| `completionFailed` | 会话未读，且最近完成的轮次以本宿主观察到的执行错误结束 |

宿主面通过 `sessionStatus` Remote 命名空间提供 `mark` 和 `follow`；失败使用 `session-status/not-found` 和 `session-status/unavailable`。前端保存的阅读记录副本是私有的：除 `ctx.uiSession.sessionStatus` 外，没有其他前端服务暴露这些记录。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

宿主为当前会话实际产生的每个 `turn/end` 分配新的标识，排除重启和分叉时合成的结束事件。回退会让原完成标识失效。宿主重启后先发送已有基线，再核对会话创建时间、继承的事件范围及最近的有效事件，通过验证后才发布保存的完成记录。宿主从记录中的序号开始读取日志，检查事件时间、轮次和结果。阅读标记不会触发会话日志刷盘，也不会修改日志。

前端提交 `throughTurn`，并在有完成标识时一并提交 `completionToken`。宿主忽略已经失效的标识。只提交轮次时，已读位置以宿主已知的完成轮次为上限。回退或复用轮次后，宿主要求使用完成标识。重做同一轮会产生新的未读提醒。自动确认保留 `manualUnread`。宿主按顺序写入文件，在原子替换成功后发布手动标记。即使之前的已读确认延迟返回，新完成的轮次仍保留提醒。

只有有序订阅流更新前端记录。`ctx.remoteAccess` 允许 `sessionStatus/follow` 时，前端通过 `ctx.remote.$stream` 和 `RemoteSnapshotStream` 接收记录。每个基线都会替换整张表，包括远端宿主断开后中继更新的基线。`changed` 帧只替换一条记录。前端合并发布连续到达的更新，每个会话只保留最新记录。收到新基线、断线或撤权时，前端丢弃尚未发布的更新。撤权会清空前端副本并取消正在等待的自动确认。LiveShare 查看者的 `readingReady` 保持 false。

前端把列表基线、本地直接 `api-session/status` 事件、待交互请求和阅读记录汇总到 `ctx.uiSession.sessionStatus`。中继会话（以 `zr~` 开头的标识）不消费原始状态事件：Controller 通过列表发布已授权的中继状态，catalog-only 与已保留子会话行会携带宿主证实的 `agentAvailable`，撤权时移除其行。自动确认需要当前主视图的 binding、相同历史版本的会话与事件窗口，以及序号、时间和轮次都与完成记录相符的 `turn/end`。旧宿主没有完成标识时，前端按轮次判断位置。仅替换同一会话的 binding 会保留手动标记。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [会话 UI 适配层](../ui-session/README.zh.md)——上级服务 `ctx.uiSession` 与待交互登记。
- [工作区浏览器](../ui-workspace/README.zh.md)——会话菜单与提醒。

-----

<a id="model-experience"></a>
## 模型体验

无，阅读记录和状态表不添加工具、提示词或会话事件。

#### KV Cache 影响

无；阅读标记和状态表不参与模型请求构建。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

阅读状态有以下运行限制：

- **并发主动标记**——以宿主最后处理的操作为准，不比较版本；延迟的主动已读可能清除较新的手动未读。自动确认（`acknowledge`）不会清除手动未读，也不会越过提交的阅读位置。唯一会自动清除手动未读的是上文的主视图切换规则，包括刷新后恢复主视图；它只在该页面可见、聚焦且正在显示该会话时生效。
- **单个宿主进程**——不同宿主进程或机器之间不互相同步。
- **存储与重载**——没有 profile 目录时，记录只保留到服务停止。后台保存失败时，宿主在内存中保留新完成的轮次并记录警告。标记失败时保留原记录。如果无法解析 profile 中的阅读记录文件，宿主会保留文件并拒绝写入，需要修复文件后重新加载服务。宿主会忽略已丢失或已被替换的完成事件。
- **仅 Web profile**——本包的行位于 Web bundle，不包含该行的 profile 不运行阅读服务。
- **元信息和传输失败**——元信息查询失败不改变阅读状态。流或协议的终态失败会禁用阅读操作，直到刷新页面；普通连接中断会自动重连。
- **已卸载和已归档的会话**——卸载会话后仍保留阅读记录。归档行隐藏未读样式和状态，行菜单和快捷键都不提供阅读标记。
- **主视图可见性**——只有已登记的主对话可以确认阅读。历史跳转或其他面板遮挡当前对话时，视图提供方需要报告不可见状态。
- **不提供消息计数或他人的阅读回执**——状态属于宿主的使用者，只记录会话级提醒。LiveShare 查看者不能读取或修改该状态。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

无。

</details>
