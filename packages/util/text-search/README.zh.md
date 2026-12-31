---
description: "面向为内存列表添加搜索框或过滤器的维护者，说明多语言模糊搜索索引。"
kind: "package-library"
---

# dsh-util-text-search

[English](README.md) | 中文

## 概述

Web 客户端中的所有内存搜索列表，以及为其提供数据的 Host 列表（例如 `@` 会话候选项），都使用同一个搜索索引。它实现[客户端搜索规则](../../client/AGENTS.md#search-and-filter)：结果按当前语言显示，匹配覆盖所有已声明的语言以及用户可用来识别条目的每个字段，并且匹配是模糊匹配。名称匹配使用 [fuzzysort](https://github.com/farzher/fuzzysort)，并固定到精确版本。本包还声明可选的 [`reference/search-policy`](#reference-search-policies) 扩展，供引用来源调用以增加拼音等匹配能力；默认索引不加载发音词典。

## 目录

- [使用本包](#use-this-package)
- [API](#api)
- [引用搜索策略](#reference-search-policies)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

它是**库，不是服务也不是插件**：无 `ctx`，也不注册任何东西。每个索引由调用方持有；浏览器打包产物会内联本包。

```ts
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import { localizedValues, TextSearchIndex, type SearchKeys } from '@deepseek-ai/dsh-util-text-search'

interface Row { readonly id: string; readonly meta?: { readonly title?: LocalizedText; readonly description?: LocalizedText } }
const keys = (row: Row): SearchKeys => ({
  fuzzy: [row.id, ...localizedValues(row.meta?.title)],
  substring: localizedValues(row.meta?.description),
})

const rows: readonly Row[] = [{ id: 'plugin-filter', meta: { title: { en: 'Plugin filter', zh: '插件筛选' } } }]
const index = new TextSearchIndex(rows, keys)
const shown = index.search('筛选')

const next = index.update([...rows, { id: 'session-search' }], keys)
```

列表变化时构建索引，每次按键时调用 `search`；React 组件在 `useMemo` 中基于列表构建索引。列表频繁变化时（例如回复运行期间侧边栏的会话列表），保留上一个索引，并用完整的新列表调用 `update`。把简短的标识文本（名称、标题、标签、可读 id）放进 `fuzzy`，把较长的文本或不透明 id（描述、提示词、路径、UUID）放进 `substring`。本地化值要传入它的所有语言，而不是解析后的显示字符串。

-----

<a id="api"></a>
## API

`index.searchTitles(query)` 是 `search` 面向标题发现的变体：它通过 `fuzzy` 与 `substring` 键匹配，并返回带 `skipped` 标记的匹配项，供调用方在截断前把较弱命中排在最后。显式传入 `pinyinSearch` 与 `pinyin` 键的索引保留拼写匹配层级：查询词至少四个字母时，它还会按顺序尝试完整音节和英文单词，允许跳字和最后一个词只输入前缀。例如，`xiumianyich` 能匹配“休眠后 DSH 会话重连异常”，`dshjiaofu` 能匹配“DSH 交付”；首字母仍须连续。引用搜索默认不启用这些键。

`createTitleRanker(query)` 针对同一查询为已匹配标题生成排名：忽略空格，依次优先完整匹配、前缀匹配、连续短语匹配、顺序匹配、乱序匹配和其他结果。其他列表保留索引顺序。

| 导出 | 角色 |
|---|---|
| `new TextSearchIndex(items, keys)` | 对每个条目调用一次 `keys`，并预处理每个键字符串。索引按引用持有 `items`；调用方不得修改该列表及其中的条目。 |
| `index.search(query)` | 查询为空白时直接返回构建时的列表本身。否则按空白字符拆分查询，保留每个查询词都能匹配至少一个键的条目，并先按总分、再按构建顺序排序。 |
| `index.searchTitles(query)` | 返回按分数排序的 `{ item, skipped }` 匹配项，供标题排序调用方使用；空白查询返回所有条目且 `skipped: false`。 |
| `index.update(items, keys)` | 基于完整的新列表返回一个新索引；新增、删除、重排和键的变化都由这份列表表达。本索引已预处理的键字符串会被复用，不再被任何条目使用的字符串会被丢弃，本索引仍然有效。 |
| `localizedValues(text)` | `LocalizedText` 的所有语言值；参数为 `undefined` 时返回 `[]`。 |
| `SearchKeys` | `{ fuzzy?, substring?, pinyin? }` 会忽略缺失的字段和空值；`pinyin` 为可选启用项，必须向索引传入转换器。 |
| `new TextSearchIndex(items, keys, pinyinSearch)` | 为当前索引及后续更新启用 `pinyin` 字段。保留给显式启用的调用方；引用来源改用策略事件。 |
| `preparePinyin(text)` 和 `matchPinyin(key, query)` | 在索引之外预处理中文名称并匹配拼音。保留给显式调用方，例如自定义路径排序。 |
| `matchSessionCandidates(items, policy, fields)` | 按输入顺序把策略匹配转换为 `SessionSearchHit<T>`，缺失的分数归一化为 `0`。 |
| `isFileSearchPolicy(policy)` 和 `isSessionSearchPolicy(policy)` | 收窄监听器返回的策略类型，判断其提供文件评分还是会话匹配。 |

匹配规则：

- 两类键和查询都先经过 NFKC 规范化、去除拉丁式变音符号（U+0300–U+036F）和字母笔画、转为小写，再进行比较，因此 `web` 匹配 `ＷＥＢ`，`lodz` 匹配 `Łódź`。在其他文字中会改变字母的附加符号（如假名浊音符号）保持不变。只由被去除的附加符号组成的查询词会被忽略。
- 查询词是某个 **`fuzzy`** 键的子串，或是该键的 fuzzysort 子序列且该子序列从词首开始（分隔符之后、驼峰命名的大写字母处，或任一 CJK 字符处）时，该键匹配，因此 `cpt` 匹配 `compact`，但 `fab` 不匹配 `Refactor build`。
- 只有查询词是某个 **`substring`** 键的连续子串时，该键才匹配。分散在一句话中的子序列不算匹配，因此 `invoice` 不会匹配无关的任务提示词。
- 显式提供拼音键时，至少两个字母的查询词从音节边界开始匹配，忽略大小写。最后一个音节可以只输入一部分，也可以输入连续汉字的首字母。用 `v` 表示 `ü`。词典按词组选择读音。
- 每个查询词优先匹配 `fuzzy` 键前缀，其次是 `fuzzy` 键子串、模糊子序列和 `substring` 键子串。带拼音键的索引会把全拼匹配排在 `fuzzy` 键子串与模糊子序列之间，拼音首字母排在最后。分数相同时保持构建顺序。

<a id="reference-search-policies"></a>
## 引用搜索策略

引用来源通过 Cordis 的同步 `reference/search-policy` bail 事件接受可选策略。来源在完成自身的可见性、资格与授权检查之后、匹配和限额之前，对每次查询调用一次 `ctx.bail('reference/search-policy', request)`；第一个返回策略的监听器认领本次查询，返回 `undefined` 时继续询问下一个监听器，全部未认领时保持原生搜索。Host 与 Client 各自在自己的上下文上调用该事件，因此策略注册在拥有该来源的上下文上；该约定不使用进程级状态，也不导入其他插件的私有实现。

`ReferenceSearchPolicyRequest` 携带 `kind: ReferenceSearchKind`（`'workspace' | 'directory' | 'external' | 'session' | 'draft-title'`）、查询文本 `query`（目录查询传入末段）、用于按索引或目录隔离策略缓存的稳定空对象 `owner`，以及缓存容量 `limit`。监听器返回 `FileSearchPolicy` 或 `SessionSearchPolicy`：

| 导出 | 约定 |
|---|---|
| `FileSearchPolicy` | `score(name)` 为可见的工作区相对路径（`workspace`）或目录条目名（`directory`）返回可选的额外分数；返回 `undefined` 表示没有增强命中。来源按原生分数与返回分数中的较大值排序。 |
| `SessionSearchPolicy` | `match(fields)` 接收 `SessionSearchFields`，返回 `SessionSearchMatch` `{ skipped, rank, score? }`，返回 `undefined` 则排除该候选。`score` 是逐词匹配分数之和，缺省为零。 |
| `SessionSearchFields` | 只有具备拼写搜索资格的真实标题才提供 `title`；`rankText` 是标题字面排序器可用的显示文本，可包含兜底标签；`fuzzy` 与 `substring` 携带原生字段。 |
| `ReferenceSearchPolicyResolver` | 返回 `ReferenceSearchPolicy` 或 `undefined` 的同步回调，由 `LocalFileReferenceService.createWorkspaceSearch` 接受以支持草稿搜索。 |

`matchSessionCandidates(items, policy, fields)` 按输入顺序把策略匹配转换为 `SessionSearchHit<T>`（`item`、`skipped`、`rank`，以及缺失时归一化为 `0` 的 `score`），`isFileSearchPolicy` 与 `isSessionSearchPolicy` 用于收窄监听器返回的策略类型。可见性、排除、授权、候选身份、限额、并列处理与插入始终由来源掌握；策略只返回匹配数据，绝不构造候选。策略出错时整次查询回退到来源的原生搜索，取消与权限错误继续传播，诊断不记录查询文本。本包不附带任何策略：拼音等增强引用匹配由注册在该事件上的可选插件提供，不安装插件时引用搜索仍可正常使用。

<a id="model-experience"></a>
## 模型体验

无，因为这个包为搜索框过滤调用方拥有的列表，不注册任何面向模型的内容。

#### KV Cache 影响

无；任何请求内容都由消费方拥有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **不容忍拼写错误**：字母调换或写错（`pluign`）时不会匹配；fuzzysort 只匹配子序列。
- **字典文案只匹配一种语言**：客户端语言字典通过 `t()` 只解析当前语言，因此标签来自这些字典的列表（例如内置 `/` 命令和快捷键名称）只能按当前语言匹配这些标签。这些条目的名称仍可按所有语言匹配。
- **插件市场和引用搜索分别维护**：插件市场在 Host 上维护自己的 MiniSearch 索引，引用来源保留各自的路径或标题排序并可叠加可选的 `reference/search-policy` 评分；两者处理的列表都比本包面向的列表更大。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

fuzzysort 固定到精确版本，因为它的分数决定所有搜索列表的顺序；升级会改变用户可见的排序，必须同时更新受影响的测试。

</details>
