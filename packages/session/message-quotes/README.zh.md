---
description: "提供选区操作并预览用户明确引用的文本。"
kind: "package-reference"
---

# @deepseek-ai/dsh-message-quotes

[English](README.md) | 中文

## 概述

`dsh-message-quotes` 在客户端注册选区操作和引用预览。输入框通过各文本块内的 `quoteRanges` 记录选中的 Markdown 引用。粘贴以 `>` 开头的文本时，仍按普通文本显示。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Web bundle 挂载此插件。Client 入口向 `ctx.uiConversation.interactions` 注册选区操作，声明 `conversation.chat.selection-actions` 子 Slot 以供其他插件在选区悬浮胶囊内追加次级操作，并通过 UserText 规则渲染引用。插件卸载时会移除这些注册。选区胶囊使用共享浮层描边与阴影。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

共享的 [Markdown 工具](../../client/ui-primitives/README.zh.md#rendering-agent-output) 编解码摘录，并在合并文本块时校验偏移。[引用规则](src/client/quote-rule.ts) 只处理已标记的范围。Quote 预览将正文及已识别的 Session 标签作为纯文本呈现，统一文字样式，不展示 reference chip 装饰。转录将引用旁的空行显示为一个空格，将该处其余的每个换行显示为换行，因此已发送消息保留草稿中的分行。选区是否可操作、原地定位与关闭由 conversation 交互服务负责；[`QuoteSelectionAction`](src/client/QuoteSelection.tsx) 从 DOM 提取文本，并在同一裁剪胶囊内以 `{ readText, clearSelection, dismiss }` 渲染 `conversation.chat.selection-actions` 次级条目。输入框负责 QuoteNode 编辑和序列化。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Session 包索引](../README.zh.md) — 相关持久化和投影包。
- [Conversation 子系统](../../../docs/subsystems/conversation.zh.md) — 编辑器和对话呈现消费方。

-----

<a id="model-experience"></a>
## 模型体验

### 引用消息文本

#### 模型可见内容

输入框将选中文本作为普通 Markdown blockquote 发送，每行带一个 `> ` 前缀。引用与相邻文本或另一个引用之间的换行由一个空行加上用户在该处输入的换行组成。Session-reference 与 skill 处理照常作用于引用文本。

#### Token 影响

引用文本及其行前缀贡献普通输入 token。

#### KV Cache 影响

该插件不改写历史。消费方将编码文本作为用户内容追加到现有前缀之后。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 消息缺少引用偏移或偏移无效时保留原文。客户端无法从未标记的命令或 Markdown 引用推断文本是否来自选区。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
