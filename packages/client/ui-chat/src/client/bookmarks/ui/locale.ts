/** Bookmark copy for the independent manager and keyboard hints. */
import type { BookmarkStatus } from '../../../bookmark-types.ts'

/** Locale namespace registered by the bookmark manager and hints. */
export const NS = 'chatBookmarks'

/** Literal shortcut captions shown in the manager footer and passive hints. */
export const keyLabels = {
  select: '↑↓',
  jump: 'Enter',
  editNote: 'Ctrl/⌘+Enter',
  remove: 'Ctrl/⌘+Shift+Backspace',
  undo: 'Ctrl/⌘+Z',
  cancel: 'Esc',
  cursorLine: 'Shift + ↑↓',
  cursorSave: 'a–z / A–Z',
} as const

/** Fixed option values in the status filter. */
export const statusOrder: readonly BookmarkStatus[] = [
  'archived', 'ancestor', 'rewound', 'changed', 'unavailable', 'missing', 'denied',
]

/** English baseline. */
export const en = {
  title: 'Bookmarks', close: 'Close', all: 'All', session: 'Session', global: 'Global', history: 'History',
  scopeLabel: 'Bookmark scope', allSessions: 'All sessions',
  search: 'Search excerpts and notes', filter: 'Filter by status', any: 'All statuses',
  available: 'Available', unavailable: 'Unavailable', checking: 'Checking…',
  local: 'This session', occupied: 'Replace existing bookmark', renameLetter: 'Change letter to',
  jump: 'Jump', edit: 'Edit', less: 'Show less', remove: 'Delete', retry: 'Retry',
  restore: 'Restore and jump', undo: 'Undo', note: 'Description', save: 'Save description',
  move: 'Move here', rename: 'Change letter or scope', previous: 'Previous', next: 'Next',
  back: 'Back', forward: 'Forward', return: 'Return', markers: 'Show markers',
  empty: 'No bookmarks yet', noHistory: 'No jumps yet', noMatch: 'No matches', busy: 'Working…',
  help: 'Keyboard shortcuts', legend: 'Highlighted letters are in use. Selecting one replaces it.',
  position: 'Set bookmark', block: 'Block', heading: 'Heading', line: 'Line', confirm: 'Save', cancel: 'Cancel',
  deleteHint: 'Choose a bookmark to delete', jumpHint: 'Choose a bookmark to visit',
  scopes: 'Lowercase letters stay in this session. Uppercase letters work across sessions.',
  keySet: 'Set bookmark', keyJump: 'Jump', keyRemove: 'Delete bookmark', keyManage: 'Manage bookmarks',
  keySelect: 'Select', keyEditNote: 'Edit description', keyUndo: 'Undo',
  statusArchived: 'Archived', statusAncestor: 'Parent archived', statusRewound: 'Content withdrawn',
  statusUnavailable: 'Cannot verify', statusMissing: 'Target missing', statusDenied: 'Access denied',
  statusChanged: 'Position changed', statusPending: 'Checking…', statusOk: 'Available',
}

/** Simplified Chinese copy. */
export const zh: typeof en = {
  title: '书签', close: '关闭', all: '全部', session: '会话内', global: '全局', history: '历史',
  scopeLabel: '书签范围', allSessions: '所有会话',
  search: '搜索摘录和描述', filter: '按状态筛选', any: '全部状态',
  available: '有效', unavailable: '不可用', checking: '校验中…',
  local: '当前会话', occupied: '替换已有书签', renameLetter: '改为字母',
  jump: '跳转', edit: '编辑', less: '收起', remove: '删除', retry: '重试',
  restore: '恢复并跳转', undo: '撤销', note: '描述', save: '保存描述',
  move: '移到此处', rename: '更改字母或作用域', previous: '上一个', next: '下一个',
  back: '后退', forward: '前进', return: '返回上次位置', markers: '显示标记',
  empty: '还没有书签', noHistory: '还没有跳转记录', noMatch: '没有匹配项', busy: '处理中…',
  help: '快捷键', legend: '高亮字母已占用，选择后将替换原书签。',
  position: '设置书签', block: '段落', heading: '标题', line: '逐行', confirm: '保存', cancel: '取消',
  deleteHint: '选择要删除的书签', jumpHint: '选择要跳转的书签',
  scopes: '小写字母用于当前会话，大写字母可跨会话跳转。',
  keySet: '添加书签', keyJump: '跳转', keyRemove: '删除', keyManage: '管理书签',
  keySelect: '选择', keyEditNote: '编辑描述', keyUndo: '撤销',
  statusArchived: '已归档', statusAncestor: '上级会话已归档', statusRewound: '内容已回退',
  statusUnavailable: '暂时无法验证', statusMissing: '目标不存在', statusDenied: '没有访问权限',
  statusChanged: '原位置无法确认', statusPending: '校验中…', statusOk: '有效',
}

/** Map every machine status code to a fixed localized fallback label key. */
export const statusLabelKeys: Record<BookmarkStatus, keyof typeof en> = {
  ok: 'statusOk',
  pending: 'statusPending',
  archived: 'statusArchived',
  ancestor: 'statusAncestor',
  rewound: 'statusRewound',
  unavailable: 'statusUnavailable',
  denied: 'statusDenied',
  missing: 'statusMissing',
  changed: 'statusChanged',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Transcript bookmark controls. */
    chatBookmarks: keyof typeof en
  }
}
