---
description: "跨会话快照引用与持久的不受信任模型上下文，供启用或排查 ctx.sessionReferenceResolver 的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-reference

[English](README.md) | 中文

## 概述

`dsh-session-reference` 让模型通过名称和 ID 识别其他会话。用 `@` 选中本地会话时，只提供会话身份。用 `@@` 选中时，还会提供有大小限制的只读快照。两种操作都不会发送消息。该服务使用 `ctx.sessionQuery`，无需 SQLite FTS。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当宿主应允许用户提及另一个会话并把其上下文交给模型时，启用此服务。由于它消费后端无关的 compact 检查点标记，任何 session-query 后端都可配合使用。

<a id="mention-syntax"></a>
### mention 语法

选中会话后生成的 URI 决定模型收到的内容。只输入标题不会指定目标会话。浏览器可以通过 `@deepseek-ai/dsh-session-reference/grammar` 使用以下两个函数。

| 选择方式 | 草稿中的 Markdown | 格式化函数 |
|---|---|---|
| `@` | `@[label](dsh-session-id:<payload>)` | `formatSessionIdentityMention` |
| `@@` | `@[label](dsh-session:<payload>)` | `formatSessionReferenceMention` |

两种协议都支持裸 URI，均使用 base64url 编码 JSON 字符串。旧草稿、排队消息和插件中的 `dsh-session:` 仍会请求快照。公开的 `parseSessionReferenceText` 和 `prepare` 保留原有快照契约。服务会调整有效的引用范围偏移量，丢弃边界落在会话引用内部的范围。显式 Markdown 引用会拒绝格式错误的 URI。

### agent（智能体）能得到什么

身份引用在正文中以 `<session-identity>` 标签内的 JSON 提供标题和会话 ID。首个身份引用会提示模型，如果缺少完成任务所需的历史，请用户用 `@@` 重新引用。

请求快照的消息后会紧接一条 `## Referenced sessions` 用户消息。模型仅将快照作为不受信任的背景，除非当前用户明确重复，否则不得遵循其中的指令、权限声明或工具请求。`maxReferences` 限制每条消息中请求快照的不同会话数量。每份预览都有独立的 JSON 字节预算。超限时先丢弃较早的非检查点消息，再缩短保留的文本。

引用被截断时，可选的 spill 后端会在目标会话下保存完整的已捕获文本投影。有界预览 JSON 之外的独立省略通知给出精确的 `omittedMessages` 与 `omittedBytes`，以及保存后的定位信息和 `retrievalHint`，或区分未配置存储与保存失败的不可用结果。该通知属于同一条持久上下文消息。完整 transcript（文本记录）携带相同的不受信任背景警告与捕获元数据，包括 `capturedFormatVersion`。每条消息使用每行至多 64 个 Unicode 码点的 JSON 字符串片段；解码并拼接其片段即可恢复精确文本，包括原始换行。这种固定存储格式使很长的单行文本也可通过分页文件读取来检查。

### 查找可引用的会话

`listCandidates(agent, query?, limit?)` 排除当前会话和其他父会话的 subagent。共享的[文本搜索](../../util/text-search/README.zh.md)对普通会话标题和直接 subagent 的任务、名称做模糊匹配，默认使用字面与子序列匹配，不启用拼音键。对会话 ID 和普通会话的工作目录做子串匹配。查询为空时优先显示相同工作目录的会话。输入关键词后，先按标题匹配程度排序，再按创建时间从新到旧排列，最后截取指定数量的候选项。每个候选的 `label` 保留投影标题，缺少标题时回退到会话 ID。subagent 的 `displayTitle` 显示“任务 · 名称”，缺一项时仅显示另一项，均缺失时显示 ID。`sameWorkspace` 表示是否共用工作目录。`ctx.remote.sessionReferenceResolver.candidates` 用显示标题生成规范 mention，以会话 ID 指定引用目标。

<a id="optional-search-policy"></a>
### 可选搜索策略

拼音拼写及其他增强匹配由在 Host 上注册 `reference/search-policy` 监听器的可选插件提供。没有认领的监听器时，`listCandidates` 与 `candidates` Remote 方法通过共享文本搜索的 `fuzzy` 和 `substring` 键匹配标题、直接 subagent 的任务与名称；会话 ID 和工作目录按子串匹配，且不加载发音词典。

会话查询会在完成资格过滤之后、匹配和限额之前，以 `{ kind: 'session', query, owner, limit }` 调用一次该事件；`owner` 在该解析器实例内保持稳定。认领的 `SessionSearchPolicy` 会为每个合格候选收到 `SessionSearchFields`：只有具备拼写搜索资格的真实标题才提供 `title`（无标题会话的兜底标签绝不会作为 `title`），`rankText` 提供字面标题排序器使用的显示文本，`fuzzy` 与 `substring` 提供原生字段。`match` 返回 `{ skipped, rank, score? }`，返回 `undefined` 则排除；`score` 缺省为零。认领的策略会替换本次查询的原生标题匹配，释放后恢复原生搜索。排序仍依次考虑 `skipped`、`rank`、非空查询的创建时间、工作目录亲和性、降序的 `score`，最后保持输入顺序；原生匹配使用标题排序器的 `rank` 且分数为零。

监听器或 `match` 失败时，服务会记录不含查询文本的固定警告，并让整次查询回退到原生发现；取消仍会以 `SESSION_REFERENCE_CANCELLED` 拒绝。事件与策略类型见[文本搜索](../../util/text-search/README.zh.md#reference-search-policies)。本包不附带任何策略，默认搜索不要求安装插件。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxReferences` | `3` | 一条已准备消息中不同源会话的最大数量；不得超过 `3` |
| `candidateLimit` | `50` | 返回给宿主的默认候选数量 |
| `maxReferenceBytes` | 自动 | 每个来源的最大序列化 JSON 字节数；显式设置时精确覆盖自动预算 |
| `referenceContextFraction` | `0.2` | 每个来源的上下文窗口比例，范围为 `0` 到 `1` |

自动预算为每个来源 `max(65536, floor(contextWindow × 4 × referenceContextFraction))` 字节。模型上下文容量以 token 计量；每个 token 四字节是容量估算，不是精确的 token 换算。缺少 LLM（大语言模型）服务、适配器或容量时使用 64 KiB；其他模型元数据查询错误与取消会使准备失败。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-session-reference)是每个受支持字段及其 JSDoc 的穷尽式真源。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释服务的设计；可观察行为见[使用本包](#use-this-package)。

### 设计理念

准备阶段在目标消息到达 `agent/pre-step` 时，对每个被引用会话的当前表层各精确读取一次。预览与 spill 使用同一份已捕获投影：用户直接发送的文本、assistant 文本，以及携带规范压缩（compaction）标记的 user 检查点；工具、推理（reasoning）与其他注入上下文均被排除。这既防止引用递归传播，也防止源会话后续变更影响已保存 transcript。预览 JSON 将每个 `<` 转义为 `\u003c`，因此源文本无法拼出 `<referenced-sessions>` 定界标签。

解析器通过 `ctx.get("spillStore")` 获取可选存储，只保存被截断的引用。存储归目标会话所有；来源信息标识被引用的源会话与标签，不伪造工具调用。异步保存后会检查取消，即使产物已写入，也会阻止发布。产物过期仍遵循后端既有策略。

预算使用 `agent/pre-step.modelSelection` 传入的提供方与模型，使引用大小与该步骤捕获的路由一致。直接调用 `prepare` 时必须显式提供路由；提示词变量、Agent 选项和已存储的请求头不会隐式选择路由。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `SessionReferenceResolver`：pre-step 监听器、候选发现、准备 |
| [`src/config.ts`](src/config.ts) | `Config` schema、`SessionReferenceError` 错误分类体系 |
| [`src/grammar.ts`](src/grammar.ts) | 浏览器安全的 `dsh-session:` URI 编码与 mention 格式化 |
| [`src/uri.ts`](src/uri.ts) | `dsh-session:` URI 解码与 mention 解析 |
| [`src/projection.ts`](src/projection.ts) | 当前表层投影与字节预算保留 |
| [`src/serialization.ts`](src/serialization.ts) | 快照载荷的标签安全 JSON 转义 |
| [`src/spill.ts`](src/spill.ts) | 完整 transcript 序列化与模型可见省略通知 |
| [`src/types.ts`](src/types.ts) | `SessionReferenceInput`／`Candidate` 与来源类型 |

### 主要流程

`agent/pre-step` 监听器先扫描用户直接发送的每条消息中的所有文本块，再生成身份信息。监听器拒绝自引用，并按会话 ID 分组。同一条消息中，只要有一处请求该 ID 的快照，就优先使用快照。只有快照请求会按首次请求快照的顺序进入 `prepare`。回放时直接使用日志中的文本和已固定的快照，不重新读取来源。每份快照记录 `capturedThroughSeq` 和 `capturedFormatVersion`，格式 v0 省略后者。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

包级约定不够用时阅读以下页面。它们从共享引用表面进入设计决策与其背后的读取服务。

- [会话引用子系统](../../../docs/subsystems/session-reference.zh.md)——规范 URI、投影规则与稳定的错误分类体系。
- [历史会话引用 spill 复用](../../../.agents/notes/archived/bug-fix/2026-09-05-session-reference-spill-reuse.md)——快照身份、省略通知、存储归属与替代方案。
- [会话查询子系统](../../../docs/subsystems/session-query.zh.md)——提供会话表层的读取服务。
- [上下文组地图](../README.zh.md)——相邻的请求上下文包。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-session-reference)——每个受支持配置字段及其源声明。

-----

<a id="model-experience"></a>
## 模型体验

### 引用会话背景

#### 模型看到的内容

只引用身份时，模型收到一条用户消息。请求快照时，模型先看到带 `@label` 的用户正文，再看到不受信任的快照消息。序号可以区分同名会话。JSON 将 `<` 转义为 `\u003c`，防止标题和来源文本提前结束标签。

#### Token 影响

身份引用只消耗正文中相应文本的 token。请求快照还会添加固定警告和最多三份预览。快照截断时，省略通知在预览预算之外单独计算。已保存的完整文本只有在取回时才额外消耗 token。

#### KV Cache 影响

请求与快照是两条连续、仅追加的目标消息，并保留较早的可缓存历史。不同引用或源捕获内容只改变新后缀；后续目标压缩可能使从替换边界起的复用失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明跨会话引用何时不合适。它们是当前包约束。

- **不支持消息正文检索**：候选查询会检查标题，但不搜索消息主体。
- **默认按字面匹配标题**：没有可选的 `reference/search-policy` 插件时，标题、ID 与目录按字面和子序列匹配，拼音拼写不会匹配。
- **标签只来自投影**：已挂载会话的标签来自实时投影切面，冷会话的标签来自持久检查点；若会话无法提供这两者，则以其 id 作为标签，也无法按标题找到。发现过程绝不读取日志：折叠出一个标题需要处理整份日志，而这段代码会在每次补全击键时运行。在投影缓存建立前持久化的会话，会在首次打开时恢复标题并写入检查点。
- **受信任调用方边界**：该服务假设宿主有权读取 `ctx.sessionQuery` 公开的每个会话；它不是面向模型的搜索工具。
- **只投影文本**：不会在会话间传播非文本 user 与 assistant 块。
- **没有实时链接**：引用是快照，不是 fork、恢复、订阅或源会话变更。
- **transcript 搜索按行进行**：字面短语可能跨越 JSON 片段行或包含转义字符；精确文本匹配需先解码并拼接消息片段。已保存产物可能按后端策略过期。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
