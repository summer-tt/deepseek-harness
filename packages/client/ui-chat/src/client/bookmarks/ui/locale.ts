/** Bookmark copy shared by the right sidebar and manager. */
export const NS = 'chatBookmarks'

/** English baseline. */
export const en = {
  title: 'Bookmarks', close: 'Close', current: 'Current', global: 'Global', all: 'All', history: 'History',
  search: 'Search bookmarks, notes and sessions', filter: 'Filter by status', any: 'All statuses', available: 'Available',
  unavailable: 'Unavailable', add: 'Mark this position', local: 'This session', occupied: 'Replace existing bookmark',
  jump: 'Jump', edit: 'Edit', remove: 'Delete', retry: 'Retry', restore: 'Restore and jump', undo: 'Undo',
  note: 'Note', save: 'Save note', move: 'Move here', rename: 'Change letter or scope', manage: 'Manage bookmarks',
  previous: 'Previous', next: 'Next', back: 'Back', forward: 'Forward', return: 'Return', markers: 'Show markers',
  empty: 'No bookmarks yet', noHistory: 'No jumps yet', noMatch: 'No matches', busy: 'Working…',
  help: 'Keyboard shortcuts', legend: 'Highlighted letters are in use. Selecting one replaces it.',
  position: 'Set bookmark', block: 'Block', heading: 'Heading', line: 'Line', confirm: 'Save', cancel: 'Cancel',
  deleteHint: 'Choose a bookmark to delete', jumpHint: 'Choose a bookmark to visit',
  scopes: 'Lowercase letters stay in this session. Uppercase letters work across sessions.',
  less: 'Show less', guide: 'Jump to saved places in the conversation',
  howTo: 'Press m in the conversation, then a letter to save the highlighted line.',
}

/** Simplified Chinese copy. */
export const zh: typeof en = {
  title: '书签', close: '关闭', current: '当前', global: '全局', all: '全部', history: '历史',
  search: '搜索书签、备注和会话', filter: '按状态筛选', any: '全部状态', available: '可用', unavailable: '不可用',
  add: '标记当前位置', local: '当前会话', occupied: '替换已有书签', jump: '跳转', edit: '编辑', remove: '删除',
  retry: '重试', restore: '恢复并跳转', undo: '撤销', note: '备注', save: '保存备注', move: '移到此处',
  rename: '更改字母或作用域', manage: '管理书签', previous: '上一个', next: '下一个', back: '后退',
  forward: '前进', return: '返回上次位置', markers: '显示标记', empty: '还没有书签', noHistory: '还没有跳转记录',
  noMatch: '没有匹配项', busy: '处理中…', help: '快捷键',
  position: '设置书签', block: '段落', heading: '标题', line: '逐行', confirm: '保存', cancel: '取消',
  legend: '高亮字母已占用，选择后将替换原书签。', deleteHint: '选择要删除的书签', jumpHint: '选择要跳转的书签',
  scopes: '小写字母用于当前会话，大写字母可跨会话跳转。',
  less: '收起', guide: '查看已保存的位置，跳转到对话原文',
  howTo: '在对话中按 m，再按一个字母，保存高亮行。',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Transcript bookmark controls. */
    chatBookmarks: keyof typeof en
  }
}
