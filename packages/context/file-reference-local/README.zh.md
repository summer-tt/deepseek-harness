---
description: "面向用户与维护者的本地工作区 @file 补全提供方，用于启用、调整规模或排查 ctx.fileReferences 的发现能力。"
kind: "package-reference"
---

# @deepseek-ai/dsh-file-reference-local

[English](README.md) | 中文

## 概述

agent（智能体）及宿主 UI 可以用各 agent 本地工作区中经过排序的路径补全 `@file` mention；有界发现让大型仓库也能保持响应迅速。结果会在工具活动后刷新且不会阻塞补全，并且始终不会跟随目录符号链接。模型还会收到稳定的使用指引，说明如何借助 `read` 工具理解引用路径。当 `read` 使用 Harness 宿主文件系统时选择本包；远程或虚拟命名空间需要与之匹配的发现能力。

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

切换 Session 工作目录后，旧目录的搜索索引会被丢弃；下一次补全会搜索新目录。

当 `@file` 补全应发现 Harness 宿主自身的文件系统——即随附 `read` 工具所操作的命名空间——时，挂载此提供方。每个 agent 的工作区从其 Session 当前工作目录开始建立索引。

### 启用提供方

默认设置适合典型工作区，因此最小挂载无需任何配置：

```yaml
- name: '@deepseek-ai/dsh-file-reference-local'
  config:
    maxResults: 20
```

### 你能得到什么

在宿主 UI 中输入 `@` 会为指定 agent 返回至多 `maxResults` 个排序路径候选。包含 `/` 的查询直接列出匹配目录的条目；裸查询对有界递归索引做模糊排序。目录候选以尾斜杠保持 mention 开放。任何工具结果之后，该 agent 的索引会被标记为陈旧：下一次查询仍由它作答，其替代品在后台构建，因此重建不会挡在光标前面。

中文名称按输入字符、路径文本和子序列匹配；提供方按字面匹配，默认不加载发音词典，也不按拼音匹配。输入 `@docs/协调` 时，搜索会打开名为 `docs` 的目录，在当前层级匹配名称中含“协调”的条目。选中目录后按 Tab 即可填入实际目录名，继续查找下一级。拼音等增强匹配由响应 Host `reference/search-policy` 事件的可选插件提供；没有插件时文件补全仍可正常使用。

<a id="optional-search-policy"></a>
### 可选搜索策略

每次工作区或目录查询都会在完成可见性与排除过滤之后、截取 `maxResults` 之前调用一次可选的同步解析器，传入 `ReferenceSearchPolicyRequest`：裸查询的 `kind` 为 `'workspace'`，路径查询为 `'directory'`；`query` 为完整查询或目录末段；`owner` 是该工作区索引或当前目录的稳定空对象；`limit` 是工作区条目预算（`maxEntries`）。返回的 `FileSearchPolicy` 通过 `score(name)` 为可见条目评分：工作区查询传入工作区相对路径，目录查询传入条目名。提供方按原生分数与有限返回分数中的较大值排序；返回 `undefined` 不增加匹配。

可见性、隐藏路径处理、排除目录、`maxEntries` 扫描上限、`maxResults` 截断、目录并列优先和路径排序仍由提供方掌握。策略出错时整次查询回退到原生排序，服务会记录不含查询文本的固定警告；取消仍会拒绝请求。没有策略时使用原生排序，且不加载发音词典。拼音等增强匹配来自在 Host 上注册 `reference/search-policy` 监听器的可选插件，而非本包；事件与类型约定见[文本搜索](../../util/text-search/README.zh.md#reference-search-policies)。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxResults` | `20` | 单次查询返回的排序候选最大数量 |
| `maxEntries` | `50000` | 每个 agent 工作区建立索引的文件与目录最大数量 |
| `excludedDirectories` | `['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target', '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle']` | 遍历与候选中排除的目录基名 |

所有数值都必须是正的安全整数，所有排除名都必须是不含 `/` 或 `\` 的非空基名。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释提供方的设计；可观察行为见[使用本包](#use-this-package)。

### 设计理念

尚未创建 Agent 的草稿可以使用 `LocalFileReferenceService.createWorkspaceSearch(root, resolvePolicy?)` 按默认上限检索文件；可选第二参数接收同样的 `workspace` 与 `directory` 策略请求，单参数调用继续支持并保持原生排序。每个索引持有稳定的工作区 `owner`，并最多持有最近一个目录的 `owner`。服务类的 `defaultExcludedDirectories` 列出了对应的排除目录。调用方选择已获授权的工作区根目录，文件变化时使索引失效，访问结束时释放索引。

提供方为每个 agent 维护一个可复用的 `WorkspaceFileSearch`，以该会话的 `cwd` 为根。目录范围查询（`a/b/...`）列出实时目录状态，裸模糊查询共享一次有界递归遍历。每个工作区仅首次裸查询会等待该遍历；`tool/result` 事件把已完成的条目标记为陈旧，下一次裸查询在替代品构建期间继续由它作答。模型指引是按 agent 的提示词段，提供方为它服务的每个 agent 贡献该段，无论是否注册了 `read` 工具；创建会等待提示词安装，安装失败会回滚 agent；agent dispose（资源释放）时会同时释放索引与提示词 fiber。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `LocalFileReferenceService`：配置校验、按 agent 搜索、提示词安装 |
| [`src/search.ts`](src/search.ts) | `WorkspaceFileSearch`：遍历、排序、排除、陈旧标记与后台重建 |

### 主要流程

`list(agent, query, signal)` 先过滤隐藏路径与排除条目，再对目录条目或索引中的路径排序，最后取前 `maxResults` 项。原生排序优先完整名称、名称前缀、名称子串、路径子串和子序列；可选策略分数与该原生分数取较大值参与排序。分数相同时目录优先，其次是较短路径，最后按路径文本排序。`tool/result` 事件会让指定 agent 的索引失效，下次搜索仍可使用旧索引，同时在后台重建。搜索会跳过不可读或已排除的子目录。如果根目录不可读，本次遍历失败，原有索引仍然可用。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

包级约定不够用时阅读以下页面。它们从本提供方所实现的 seam 进入其候选所指向的工具。

- [文件引用 seam](../file-reference/README.zh.md)——本提供方所实现的服务约定与 `@file` 语法。
- [会话引用子系统](../../../docs/subsystems/session-reference.zh.md)——宿主 UI 背后的共享文件引用约定。
- [文件系统工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-fs)——发现能力必须匹配其命名空间的 `read` 工具。
- [上下文组地图](../README.zh.md)——相邻的请求上下文包。

-----

<a id="model-experience"></a>
## 模型体验

### 文件引用指引

#### 模型看到的内容

对于它服务的每个 agent，提供方都会贡献以下稳定的系统提示词段；该段提及 `read` 工具，但不检查该工具是否已注册：

##### 文件引用指令

```markdown
Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.
```

#### Token 影响

该影响固定：提供方服务的每个 agent 都会有这一句；候选查询本身不增加 token，所选路径只会贡献普通用户消息中的对应字符。

#### KV Cache 影响

该稳定句子会加入系统提示词前缀。挂载或移除此提供方会改变该前缀；查询、候选项和索引陈旧标记不会改变前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明该提供方何时不合适。它们是当前包约束。

- **宿主本地命名空间**：提供方扫描 Harness 宿主的文件系统，因此远程或虚拟 `read` 实现需要使用命名空间与该工具一致的提供方。
- **有界的提示性索引**：超大型工作区可能省略 `maxEntries` 之后的路径；被排除或无法读取的目录不会出现。默认排除项只列没有任何生态用作源码目录的构建产物；`lib` 被刻意排除在外，因此构建进 `lib` 的工作区需通过 `excludedDirectories` 自行加上。
- **没有内置拼写搜索**：匹配只使用字面名称、路径和子序列。拼音或其他增强匹配需要可选的 `reference/search-policy` 插件；没有插件时，转写查询不会返回候选。
- **一次失效的陈旧窗口**：紧接工具结果之后的裸查询反映的是上一次遍历时的目录树；下一次查询才看到重建结果。
- **没有忽略文件语义**：`.gitignore` 和其他项目忽略文件不会影响发现；系统只排除已配置的目录基名。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
