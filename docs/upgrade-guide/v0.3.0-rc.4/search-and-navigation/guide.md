---
kind: upgrade-guide
description: Plugins using the fork's pinyin exports or composer deletion method must migrate, and panel, picker and image shortcuts now require a plugin.
---

# Update search and navigation plugins

English | [中文](guide.zh.md)

## Change

In this fork, `@deepseek-ai/dsh-util-text-search` drops `preparePinyin`, `matchPinyin`, `pinyinSearch`, `PinyinSearchKey`, `SearchKeys.pinyin` and the third `TextSearchIndex` constructor argument. Native `searchTitles()` still returns `{ item, skipped }` entries.

`conversationNavigation.deleteBackwardBy` replaces `deleteWordBackward`. The plugin supplies word boundaries. Keyboard Navigator now registers `layout.focusLeft`, `layout.focusRight`, `layout.widenRightbar`, `layout.narrowRightbar`, `sidebar.tab.next` and `sidebar.tab.previous`. Without the plugin, these commands are absent.

Keyboard Navigator also owns `session.panel.toggle`, the Host and workspace shortcuts on the new session page, and numbered image shortcuts and hints there. The panel button, pickers and image preview still work without it.

## Migration

1. Remove imports of the retired search symbols. Keep native keys for literal searches. For enhanced reference matching, provide a synchronous `reference/search-policy` handler or enable @ Finder. Verify that a Chinese title matches by spelling with the policy and by its original text without it.
2. Upgrade Keyboard Navigator to `0.1.12` before switching Core. For custom shortcuts, check for `deleteBackwardBy` and pass the focused root, repeat flag and a synchronous start-offset function over the supplied text. Use `layout.prepareFocusMove`, `layout.prepareRightbarResize` and `sidebarRight.prepareTabCycle` to prepare actions only when available.
3. Confirm each command appears once in shortcut settings. Check that one backward deletion takes one undo and Desktop `Ctrl+Tab` switches one focused sidebar tab. To roll back, restore Core before downgrading Navigator.
