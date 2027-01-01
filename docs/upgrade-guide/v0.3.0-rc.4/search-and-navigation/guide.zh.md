---
kind: upgrade-guide
description: 使用此 fork 的拼音导出或输入框删除方法的插件需要迁移，面板、选择器和图片快捷键改由插件提供。
---

# 更新搜索和导航插件

[English](guide.md) | 中文

## 变更

此 fork 的 `@deepseek-ai/dsh-util-text-search` 移除了 `preparePinyin`、`matchPinyin`、`pinyinSearch`、`PinyinSearchKey`、`SearchKeys.pinyin` 和 `TextSearchIndex` 构造函数的第三个参数。原生 `searchTitles()` 仍返回 `{ item, skipped }` 条目。

`conversationNavigation.deleteBackwardBy` 取代了 `deleteWordBackward`。插件负责计算词边界。Keyboard Navigator 现在注册 `layout.focusLeft`、`layout.focusRight`、`layout.widenRightbar`、`layout.narrowRightbar`、`sidebar.tab.next` 和 `sidebar.tab.previous`。未安装插件时，这些命令不可用。

Keyboard Navigator 还负责 `session.panel.toggle`、新建会话页的 Host 和工作区选择快捷键，以及该页面的图片数字快捷键和编号提示。未安装插件时，仍可使用面板按钮、选择器和图片预览。

## 迁移

1. 移除已废弃的搜索符号导入。保留原生搜索字段用于原文匹配。要增强引用搜索，请提供同步的 `reference/search-policy` 处理函数或启用 @ Finder。验证启用策略时可按拼音查找中文标题，停用时仍能按原文找到标题。
2. 先将 Keyboard Navigator 升级到 `0.1.12`，再切换 Core。自定义快捷键应先检查 `deleteBackwardBy` 是否可用，再传入焦点所在的编辑器根元素、按键重复标记和根据所给文本同步计算起始偏移量的函数。仅在相应方法可用时通过 `layout.prepareFocusMove`、`layout.prepareRightbarResize` 和 `sidebarRight.prepareTabCycle` 准备操作。
3. 确认快捷键设置中每条命令只出现一次。验证一次撤销能恢复一次向后删除的内容，并在 Desktop 上验证 `Ctrl+Tab` 只切换焦点所在侧栏面板的一个标签。回退时先恢复 Core，再降级 Navigator。
