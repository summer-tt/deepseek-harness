/** Bookmark navigation notices, independent of the management surface. */
export const zh = {
  add: '添加书签',
  search: '搜索书签',
  sequence: '从输入框执行书签命令', archived: '会话已归档', ancestor: '上级会话已归档',
  rewound: '内容已回退，请重新设置书签', unavailable: '暂时无法验证书签，请重试', denied: '没有访问权限',
  missing: '目标不存在', changed: '原位置无法确认，请重新定位', pending: '正在生成',
  draft: '草稿尚未保存，已取消跳转', conflict: '书签已在其他设备更新，请核对后再操作',
  empty: '此字母尚未设置书签', end: '没有可跳转的位置', saved: '已设置书签', removed: '已删除书签',
  moved: '已移动书签', undone: '已撤销', failed: '无法保存书签，请重试', invalid: '请使用单个英文字母',
  choose: '请先在对话中选择位置',
}
/** English bookmark notices. */
export const en: Record<keyof typeof zh, string> = {
  add: 'Add bookmark',
  search: 'Search bookmarks',
  sequence: 'Enter a bookmark command from the composer', archived: 'Conversation archived', ancestor: 'Parent conversation archived',
  rewound: 'Content withdrawn. Set the bookmark again.', unavailable: 'Cannot verify this bookmark. Try again.', denied: 'Access denied',
  missing: 'Target no longer exists', changed: 'Position changed. Set the bookmark again.', pending: 'Streaming',
  draft: 'Draft not saved. Jump cancelled.', conflict: 'Bookmarks changed on another device. Check and try again.',
  empty: 'No bookmark for this letter', end: 'No available destination', saved: 'Bookmark set', removed: 'Bookmark deleted',
  moved: 'Bookmark moved', undone: 'Change undone', failed: 'Cannot save bookmark. Try again.', invalid: 'Choose one letter from A to Z or a to z',
  choose: 'Select a position in the conversation first',
}
/** One localized navigation or edit outcome. */
export type Notice = keyof typeof zh
