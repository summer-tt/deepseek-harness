/** Layout command labels. */
export const zh = {
  toggle: '展开／收起左侧栏',
  focusLeft: '聚焦左侧栏',
  focusRight: '聚焦右侧栏',
}
/** English labels for the same layout commands. */
export const en: Record<keyof typeof zh, string> = {
  toggle: 'Toggle left sidebar',
  focusLeft: 'Focus left sidebar',
  focusRight: 'Focus right sidebar',
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'toggle': '左サイドバーを切り替え',
  'focusLeft': '左サイドバーにフォーカス',
  'focusRight': '右サイドバーにフォーカス',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  toggle: 'Alternar barra lateral izquierda',
  focusLeft: 'Enfocar barra lateral izquierda',
  focusRight: 'Enfocar barra lateral derecha',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  toggle: 'Basculer la barre latérale gauche',
  focusLeft: 'Focus barre latérale gauche',
  focusRight: 'Focus barre latérale droite',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  toggle: 'Linke Seitenleiste umschalten',
  focusLeft: 'Linke Seitenleiste fokussieren',
  focusRight: 'Rechte Seitenleiste fokussieren',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  toggle: 'Переключить левую боковую панель',
  focusLeft: 'Сфокусировать левую боковую панель',
  focusRight: 'Сфокусировать правую боковую панель',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  toggle: 'Alternar barra lateral esquerda',
  focusLeft: 'Focar barra lateral esquerda',
  focusRight: 'Focar barra lateral direita',
} satisfies Record<keyof typeof en, string>
