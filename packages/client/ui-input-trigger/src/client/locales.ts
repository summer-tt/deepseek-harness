/**
 * `slash.menu` namespace dictionaries: group titles keyed by source name
 * (the lookup chain returns the key itself, so an unknown source shows its
 * raw name), the pending row, and the listbox and header aria labels.
 */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'command': '指令',
  'skill': '技能',
  'subagent': '子智能体',
  'loading': '正在加载…',
  'drill.aria': '进入目录',
  'drill.hint': '进入目录',
  'drill.key': 'Tab',
  'crumbs.aria': '目录导航',
  'suggestions.aria': '触发候选建议',
  'scope.aria': '引用范围',
  'scope.all': '全部',
  'scope.files': '文件',
  'scope.sessions': '会话',
  'scope.hint': '@ 仅引用会话身份，@@ 同时召回上下文',
  'scope.context': '@@ 发送时将读取会话历史，占用模型上下文',
  'empty.sessions': '未找到匹配的会话',
  'empty.files': '未找到匹配的文件',
} satisfies Record<string, string>

/** The slash.menu namespace key union. */
export type MenuKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'command': 'Commands',
  'skill': 'Skills',
  'subagent': 'Subagents',
  'loading': 'Loading…',
  'drill.aria': 'Browse folder',
  'drill.hint': 'Browse folder',
  'drill.key': 'Tab',
  'crumbs.aria': 'Folder navigation',
  'suggestions.aria': 'Trigger suggestions',
  'scope.aria': 'Reference scope',
  'scope.all': 'All',
  'scope.files': 'Files',
  'scope.sessions': 'Sessions',
  'scope.hint': '@ for session identity only, @@ to include context',
  'scope.context': '@@ includes session history in model context when sent',
  'empty.sessions': 'No matching sessions',
  'empty.files': 'No matching files',
} satisfies Record<MenuKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'scope.context': en['scope.context'],
  'command': 'コマンド',
  'skill': 'スキル',
  'subagent': 'サブエージェント',
  'loading': '読み込み中…',
  'drill.aria': 'フォルダを参照',
  'drill.hint': 'フォルダを参照',
  'drill.key': 'Tab',
  'crumbs.aria': 'フォルダナビゲーション',
  'suggestions.aria': '候補を表示',
  'scope.aria': '参照範囲',
  'scope.all': 'すべて',
  'scope.files': 'ファイル',
  'scope.sessions': 'セッション',
  'scope.hint': '@@ またはスペースを使うとセッションのみを検索します',
  'empty.sessions': '一致するセッションがありません',
  'empty.files': '一致するファイルがありません',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'command': 'Comandos',
  'skill': 'Habilidades',
  'subagent': 'Subagentes',
  'loading': 'Cargando…',
  'drill.aria': 'Explorar carpeta',
  'drill.hint': 'Explorar carpeta',
  'drill.key': 'Pestaña',
  'crumbs.aria': 'Navegación de carpetas',
  'suggestions.aria': 'Sugerencias de activación',
  'scope.aria': 'Ámbito de referencia',
  'scope.all': 'Todo',
  'scope.files': 'Archivos',
  'scope.sessions': 'Sesiones',
  'scope.hint': '@ solo para la identidad de la sesión, @@ para incluir el contexto',
  'scope.context': '@@ incluye el historial en el contexto del modelo al enviar',
  'empty.sessions': 'No se encontraron sesiones coincidentes',
  'empty.files': 'No se encontraron archivos coincidentes',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'command': 'Commandes',
  'skill': 'Compétences',
  'subagent': 'Sous-agents',
  'loading': 'Chargement…',
  'drill.aria': 'Parcourir le dossier',
  'drill.hint': 'Parcourir le dossier',
  'drill.key': 'Onglet',
  'crumbs.aria': 'Navigation dans les dossiers',
  'suggestions.aria': 'Suggestions de déclenchement',
  'scope.aria': 'Portée de la référence',
  'scope.all': 'Tout',
  'scope.files': 'Fichiers',
  'scope.sessions': 'Sessions',
  'scope.hint': '@ pour identifier la session, @@ pour inclure le contexte',
  'scope.context': '@@ ajoute l’historique au contexte du modèle à l’envoi',
  'empty.sessions': 'Aucune session correspondante',
  'empty.files': 'Aucun fichier correspondant',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'command': 'Befehle',
  'skill': 'Fähigkeiten',
  'subagent': 'Subagenten',
  'loading': 'Laden…',
  'drill.aria': 'Ordner durchsuchen',
  'drill.hint': 'Ordner durchsuchen',
  'drill.key': 'Tab',
  'crumbs.aria': 'Ordnernavigation',
  'suggestions.aria': 'Trigger-Vorschläge',
  'scope.aria': 'Referenzbereich',
  'scope.all': 'Alle',
  'scope.files': 'Dateien',
  'scope.sessions': 'Sitzungen',
  'scope.hint': '@ nur für die Sitzungsidentität, @@ mit Kontext',
  'scope.context': '@@ fügt beim Senden den Verlauf zum Modellkontext hinzu',
  'empty.sessions': 'Keine passenden Sitzungen',
  'empty.files': 'Keine passenden Dateien',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'command': 'Команды',
  'skill': 'Навыки',
  'subagent': 'Субагенты',
  'loading': 'Загрузка…',
  'drill.aria': 'Просмотреть папку',
  'drill.hint': 'Просмотреть папку',
  'drill.key': 'Вкладка',
  'crumbs.aria': 'Навигация по папкам',
  'suggestions.aria': 'Триггерные предложения',
  'scope.aria': 'Область поиска',
  'scope.all': 'Все',
  'scope.files': 'Файлы',
  'scope.sessions': 'Сеансы',
  'scope.hint': '@ только для ссылки на сеанс, @@ для добавления контекста',
  'scope.context': '@@ при отправке добавит историю сеанса в контекст модели',
  'empty.sessions': 'Подходящих сеансов нет',
  'empty.files': 'Подходящих файлов нет',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'command': 'Comandos',
  'skill': 'Habilidades',
  'subagent': 'Subagentes',
  'loading': 'Carregando…',
  'drill.aria': 'Navegar na pasta',
  'drill.hint': 'Navegar na pasta',
  'drill.key': 'Guia',
  'crumbs.aria': 'Navegação de pastas',
  'suggestions.aria': 'Sugestões de gatilho',
  'scope.aria': 'Escopo da referência',
  'scope.all': 'Tudo',
  'scope.files': 'Arquivos',
  'scope.sessions': 'Sessões',
  'scope.hint': '@ apenas para identificar a sessão, @@ para incluir contexto',
  'scope.context': '@@ inclui o histórico no contexto do modelo ao enviar',
  'empty.sessions': 'Nenhuma sessão correspondente',
  'empty.files': 'Nenhum arquivo correspondente',
} satisfies Record<keyof typeof en, string>
