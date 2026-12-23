// @vitest-environment jsdom
/** Every added command exposes its actual catalog aria binding on its reference row. */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCatalogEntry, ShortcutCommandId, ShortcutFixedCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import { bindingIssue, initialShortcutConfig, normalizeBinding, presentBinding } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { ShortcutConfigSnapshot } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { ShortcutReference } from '../src/client/Reference.tsx'
import { createShortcutsStore } from '../src/client/store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const describeBinding: Parameters<typeof ShortcutReference>[0]['describeBinding'] = (binding) => {
  const normalized = binding === null ? null : normalizeBinding(binding, 'macos')
  return {
    binding: normalized,
    keys: presentBinding(normalized, 'macos').keys,
    issue: normalized === null ? null : bindingIssue(normalized, 'web', 'macos'),
    conflicts: [],
  }
}

const entries = [
  ['chat.turn.previous', 'Previous turn', ['Ctrl', '↑'], 'Control+ArrowUp'],
  ['chat.turn.next', 'Next turn', ['Ctrl', '↓'], 'Control+ArrowDown'],
  ['chat.turn.first', 'First turn', ['Ctrl', 'Home'], 'Control+Home'],
  ['chat.turn.last', 'Last turn', ['Ctrl', 'End'], 'Control+End'],
  ['conversation.focusComposer', 'Focus composer', ['I'], 'I'],
  ['conversation.scrollHalfPageUp', 'Half page up', ['Ctrl', 'U'], 'Control+U'],
  ['conversation.scrollHalfPageDown', 'Half page down', ['Ctrl', 'D'], 'Control+D'],
  ['layout.focusLeft', 'Focus left', ['Ctrl', 'H'], 'Control+H'],
  ['layout.focusRight', 'Focus right', ['Ctrl', 'L'], 'Control+L'],
] as const

function catalogRows(): readonly ShortcutCatalogEntry[] {
  return entries.map(([id, label, keys, aria]) => ({
    id: id as ShortcutCommandId,
    label,
    aliases: [],
    binding: { code: 'KeyI', modifiers: [] },
    modified: false,
    conflicts: [],
    issue: null,
    keys: [...keys],
    aria,
  }))
}

it('renders aria-keyshortcuts from the actual catalog entry on each added command row', () => {
  const store = createShortcutsStore().create()
  const catalog = createSnapshotStore(catalogRows())
  const config = createSnapshotStore<ShortcutConfigSnapshot>({ ...initialShortcutConfig(), status: 'ready' })
  const props = {
    actions: store.actions,
    useStore: bindSnapshotSelector(store),
    useCatalog: bindSnapshotSelector(catalog),
    useConfig: bindSnapshotSelector(config),
    useFixedCatalog: bindSnapshotSelector(createSnapshotStore<readonly ShortcutFixedCatalogEntry[]>([])),
    runtime: 'web',
    platform: 'macos',
    edit: async () => ({ status: 'saved' as const, snapshot: config.getSnapshot() }),
    recording: async () => {},
    describeBinding,
    t: makeTranslate(en),
  } as Parameters<typeof ShortcutReference>[0]
  store.actions.open()
  render(<ShortcutReference {...props} />)

  const holderOf = (label: string): Element | null => {
    const row = screen.getByText(label).closest('li')
    if (row === null) throw new Error(`missing row for ${label}`)
    return row.matches('[aria-keyshortcuts]') ? row : row.querySelector('[aria-keyshortcuts]')
  }
  for (const [, label, , aria] of entries) {
    expect(holderOf(label)?.getAttribute('aria-keyshortcuts'), label).toBe(aria)
  }

  act(() => {
    catalog.set(catalog.getSnapshot().map((row, index) => index === 0
      ? { ...row, aria: 'Meta+Shift+ArrowUp' } : row))
  })
  expect(holderOf('Previous turn')?.getAttribute('aria-keyshortcuts')).toBe('Meta+Shift+ArrowUp')
})
