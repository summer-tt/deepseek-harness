// @vitest-environment jsdom
/**
 * MenuView rendering spec, props-direct: closed store
 * renders null, groups render in roster order under localized title rows
 * (unknown sources fall back to the raw name) with pending rows as skeleton
 * placeholders, pointer picks route (source, index) back without stealing
 * focus, the highlight is exposed through aria-activedescendant +
 * aria-selected, and the list height clamps to the space above the composer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '../src/client/locales.ts'
import type {
  ComposerOccurrenceId, InputTriggerCandidate, InputTriggerCrumb, InputTriggerSource, MenuState, TriggerHit,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { MenuView } from '../src/client/MenuView.tsx'
import {
  createServiceBench, decision, policyOf,
  type CoreQueryPolicy, type PendingFetch, type PolicyDecision, type PolicyScope,
} from './query-policy-fixture.client.ts'

const hit: TriggerHit = {
  trigger: '/',
  query: 'g',
  quoted: false,
  position: 'leading',
  span: { start: 0, end: 2, draftRev: 1 },
}

const CLOSED: MenuState = { open: false, hit: null, generation: 0, groups: [], highlight: null }

function openState(partial?: Partial<MenuState>): MenuState {
  return {
    open: true,
    hit,
    generation: 1,
    groups: [
      { source: 'command', status: 'ready', items: [{ name: 'goal', description: 'Set up a goal', icon: 'file' }, { name: 'plan' }] },
      { source: 'skill', status: 'pending', items: [] },
    ],
    highlight: { source: 'command', index: 0 },
    ...partial,
  }
}

// jsdom has no scrollIntoView; the view calls it on the highlighted option.
const scrollIntoView = vi.fn()
beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView
  scrollIntoView.mockClear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// The framework-injected t seat, stubbed over the zh dictionaries (the
// default locale); the stub mirrors the LocaleRuntime key fallback, so an
// unknown source comes back verbatim (its raw name).
const t = makeTranslate(zh, commonZh)
const tick = () => Promise.resolve()

interface MenuText {
  ariaLabel: string
  all: string
  files: string
  sessions: string
  hint: string
  contextHint: string
  emptySessions: string
  emptyFiles: string
}

const menuText: MenuText = {
  ariaLabel: '引用范围',
  all: '全部',
  files: '文件',
  sessions: '会话',
  hint: '@ 仅引用会话身份，@@ 同时召回上下文',
  contextHint: '@@ 发送时将读取会话历史，占用模型上下文',
  emptySessions: '未找到匹配的会话',
  emptyFiles: '未找到匹配的文件',
}

function menuControls(
  scope: PolicyScope,
  text: MenuText = menuText,
  options: { locked?: boolean; doubleAt?: boolean; terms?: readonly string[] } = {},
): PolicyDecision['controls'] {
  const locked = options.locked === true
  return {
    ariaLabel: text.ariaLabel,
    options: [
      { value: 'all' as const, label: text.all, disabled: locked && scope !== 'all' },
      { value: 'files' as const, label: text.files, disabled: locked && scope !== 'files' },
      { value: 'sessions' as const, label: text.sessions, disabled: locked && scope !== 'sessions' },
    ],
    ...(scope === 'files' ? {} : { hint: options.doubleAt === true ? text.contextHint : text.hint }),
    ...(scope === 'files'
      ? { emptyText: text.emptyFiles }
      : scope === 'sessions' ? { emptyText: text.emptySessions } : {}),
    terms: options.terms ?? [],
  }
}

interface PolicyMountOptions {
  items?: readonly InputTriggerCandidate[]
  deferred?: boolean
  composerId?: ComposerOccurrenceId
  sourceName?: string
  supportsReferenceScope?: boolean
}

async function mountPolicy(
  draft: string,
  policy: CoreQueryPolicy | undefined,
  options: PolicyMountOptions = {},
) {
  const { inputTriggers, mint } = await createServiceBench()
  const pending: PendingFetch[] = []
  const source: InputTriggerSource = {
    trigger: '@',
    name: options.sourceName ?? 'reference',
    supportsReferenceScope: options.supportsReferenceScope ?? true,
    candidates: (session, request) => options.deferred === true
      ? new Promise<readonly InputTriggerCandidate[]>((resolve, reject) => {
        pending.push({ resolve, reject, query: request.query, request, signal: request.signal, session })
      })
      : Promise.resolve(options.items ?? [{ name: 'README.md', icon: 'file' as const }]),
    onPick: () => undefined,
  }
  inputTriggers.registerSource(source)
  if (policy !== undefined) inputTriggers.registerQueryPolicy('@', policy)
  const controller = inputTriggers.sessionOf(mint('a').actx)
  controller.track(draft, draft.length, { tier: 'plain' }, 1, options.composerId)
  await tick()
  const view = render(
    <MenuView
      {...options.composerId === undefined ? {} : { composerId: options.composerId }}
      menu={controller.menu}
      headers={controller.headers}
      onPick={(sourceName, index, action, composerId) => { controller.pick(sourceName, index, action, composerId) }}
      onCrumb={(sourceName, index, composerId) => { controller.pickCrumb(sourceName, index, composerId) }}
      onHover={(sourceName, index) => { controller.hover(sourceName, index) }}
      onDismiss={() => { controller.dismiss() }}
      onReferenceScope={(scope) => { controller.setReferenceScope(scope) }}
      t={t}
    />,
  )
  return { view, controller, inputTriggers, mint, pending, source }
}

function mount(
  state: MenuState,
  crumbs: ReadonlyMap<string, readonly InputTriggerCrumb[]> = new Map(),
  composerId?: ComposerOccurrenceId,
) {
  const menu = createSnapshotStore<MenuState>(state)
  const headers = createSnapshotStore<ReadonlyMap<string, readonly InputTriggerCrumb[]>>(crumbs)
  const onPick = vi.fn()
  const onCrumb = vi.fn()
  const onHover = vi.fn()
  const onDismiss = vi.fn()
  const onReferenceScope = vi.fn()
  const view = render(
    <MenuView
      {...composerId === undefined ? {} : { composerId }}
      menu={menu}
      headers={headers}
      onPick={onPick}
      onCrumb={onCrumb}
      onHover={onHover}
      onDismiss={onDismiss}
      onReferenceScope={onReferenceScope}
      t={t}
    />,
  )
  return { menu, headers, onPick, onCrumb, onHover, onDismiss, onReferenceScope, view }
}

/** The bounded menu shell: it owns the height clamp, the listbox scrolls inside it. */
function menuShell(): HTMLElement {
  const shell = document.querySelector('[data-trigger-menu]')
  if (!(shell instanceof HTMLElement)) throw new Error('menu shell is not rendered')
  return shell
}

/** The non-interactive group title rows (role=presentation), in document order. */
function titles(container: HTMLElement): string[] {
  return [...container.querySelectorAll('div[role="presentation"][data-source]')]
    .map(el => el.textContent ?? '')
}

describe('MenuView', () => {
  it('switches policy-provided reference scope outside the listbox without stealing focus', async () => {
    const { policy, requests } = policyOf((request) => {
      const scope = request.selectedScope ?? 'all'
      return decision(scope, {
        explicitSession: scope === 'sessions' && request.selectedScope !== undefined,
        controls: menuControls(scope),
      })
    })
    const { view, controller, pending } = await mountPolicy('@dsh', policy, { deferred: true })
    const sessions = screen.getByRole('button', { name: '会话', pressed: false })
    expect(screen.getByRole('listbox').contains(sessions)).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '全部', pressed: true }))
    expect(requests).toHaveLength(1)
    expect(fireEvent.mouseDown(sessions)).toBe(false)
    fireEvent.click(sessions)
    expect(requests.at(-1)).toMatchObject({ query: 'dsh', previousScope: 'all', selectedScope: 'sessions' })
    await tick()
    expect(controller.menu.getSnapshot().hit).toMatchObject({ referenceScope: 'sessions', explicitSession: true })
    expect(screen.getByRole('button', { name: '会话', pressed: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    expect(requests.at(-1)).toMatchObject({ selectedScope: 'files' })
    await tick()
    expect(controller.menu.getSnapshot().hit).toMatchObject({ referenceScope: 'files' })
    expect(pending.length).toBeGreaterThanOrEqual(2)

    view.unmount()
    const quoted = await mountPolicy('read @"dir/', policy, { deferred: true })
    expect(quoted.controller.menu.getSnapshot().open).toBe(true)
    expect(screen.queryByRole('group', { name: '引用范围' })).toBeNull()
  })

  it('dismisses a policy menu and aborts its request on outside pointerdown', async () => {
    const { policy } = policyOf(() => decision('all', { controls: menuControls('all') }))
    const { pending } = await mountPolicy('@dsh', policy, { deferred: true })
    expect(pending[0]!.signal.aborted).toBe(false)
    fireEvent.pointerDown(document.body)
    expect(pending[0]!.signal.aborted).toBe(true)
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('uses policy terms for session match marks instead of the hit query', async () => {
    const { policy } = policyOf(() => decision('all', {
      controls: { ariaLabel: '范围', options: [], terms: ['部署'] },
    }))
    await mountPolicy('@dsh', policy, { items: [{ name: 'DSH 部署', icon: 'session' }] })
    expect([...menuShell().querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['部署'])
  })

  it.each([
    { draft: '@@dsh', hint: '@@ 发送时将读取会话历史，占用模型上下文' },
    { draft: '@dsh agent', hint: '@ 仅引用会话身份，@@ 同时召回上下文' },
  ])('explains locked session searches for $draft', async ({ draft, hint }) => {
    const { policy, requests } = policyOf((request) => {
      const doubleAt = request.doubleAt
      const multiWord = /\s/u.test(request.query)
      const locked = doubleAt || multiWord
      return decision('sessions', {
        explicitSession: doubleAt,
        multiWord,
        consumeEmpty: locked,
        keepEmpty: locked,
        controls: menuControls('sessions', menuText, { locked, doubleAt }),
      })
    })
    await mountPolicy(draft, policy)
    const before = requests.length
    for (const name of ['全部', '文件']) {
      const button = screen.getByRole('button', { name })
      expect(button.hasAttribute('disabled')).toBe(true)
      fireEvent.click(button)
    }
    expect(requests).toHaveLength(before)
    expect(screen.getByText(hint)).toBeTruthy()
  })

  it('announces policy empty text only after every source has settled', async () => {
    const { policy } = policyOf((request) => {
      const scope = request.selectedScope ?? 'all'
      return decision(scope, {
        explicitSession: scope === 'sessions',
        keepEmpty: scope !== 'all',
        consumeEmpty: scope !== 'all',
        controls: menuControls(scope),
      })
    })
    const { controller, pending } = await mountPolicy('@dsh', policy, { deferred: true })
    fireEvent.click(screen.getByRole('button', { name: '会话' }))
    await tick()
    expect(controller.menu.getSnapshot().groups.every(group => group.status === 'pending')).toBe(true)
    expect(screen.queryByText('未找到匹配的会话')).toBeNull()
    await act(async () => {
      pending.at(-1)!.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('status').textContent).toBe('未找到匹配的会话')
    expect(screen.queryByRole('option')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    await tick()
    await act(async () => {
      pending.at(-1)!.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('status').textContent).toBe('未找到匹配的文件')
  })

  it('renders policy-provided control labels, hint, and empty text', async () => {
    const customText: MenuText = {
      ariaLabel: '筛选维度',
      all: '总览',
      files: '文档',
      sessions: '对话',
      hint: '自定义提示',
      contextHint: '快照提示',
      emptySessions: '没有对话',
      emptyFiles: '没有文档',
    }
    const { policy } = policyOf((request) => {
      const scope = request.selectedScope ?? 'all'
      return decision(scope, {
        explicitSession: scope === 'sessions',
        keepEmpty: scope !== 'all',
        consumeEmpty: scope !== 'all',
        controls: menuControls(scope, customText),
      })
    })
    const { pending } = await mountPolicy('@x', policy, { deferred: true })
    expect(screen.getByRole('group', { name: '筛选维度' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '总览', pressed: true })).toBeTruthy()
    expect(screen.getByText('自定义提示')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    await tick()
    await act(async () => {
      pending.at(-1)!.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('status').textContent).toBe('没有对话')
    fireEvent.click(screen.getByRole('button', { name: '文档' }))
    await tick()
    expect(screen.queryByText('自定义提示')).toBeNull()
    await act(async () => {
      pending.at(-1)!.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('status').textContent).toBe('没有文档')
  })

  it('keeps disabled rows visible without forwarding picks', () => {
    const { onPick } = mount(openState({ highlight: null, groups: [
      { source: 'reference', status: 'ready', items: [{ name: 'Peer', disabled: true }] },
    ] }))
    const row = screen.getByRole('option', { name: 'Peer' })
    expect(row.hasAttribute('disabled')).toBe(true)
    fireEvent.mouseDown(row)
    expect(onPick).not.toHaveBeenCalled()
  })

  it('marks session title match terms from policy controls across spaces', async () => {
    const title = 'İ 🚀DSH  Agent 部署 DSH'
    const terms = '部署 🚀dshagent DSH'.toLowerCase().match(/\S+/gu) ?? []
    const { policy } = policyOf(() => decision('sessions', {
      multiWord: true,
      consumeEmpty: true,
      controls: menuControls('sessions', menuText, { locked: true, terms }),
    }))
    await mountPolicy('@部署 🚀dshagent DSH', policy, { items: [
      { name: title, icon: 'session' }, { name: 'DSH', icon: 'file' }, { name: '拼音', icon: 'session' },
    ] })
    expect(screen.getAllByRole('option')[0]?.textContent).toBe(title)
    expect([...menuShell().querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['🚀DSH', 'Agent', '部署', 'DSH'])
  })

  it('renders no filter controls without a policy while keeping the native @@ snapshot hint', async () => {
    const first = await mountPolicy('@dsh', undefined, { items: [{ name: 'README.md' }] })
    expect(screen.queryByRole('group', { name: '引用范围' })).toBeNull()
    expect(screen.queryByRole('button', { name: '全部' })).toBeNull()
    expect(screen.queryByRole('button', { name: '文件' })).toBeNull()
    expect(screen.queryByRole('button', { name: '会话' })).toBeNull()
    expect(screen.queryByText('@ 仅引用会话身份，@@ 同时召回上下文')).toBeNull()
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['README.md'])
    first.view.unmount()

    await mountPolicy('@@dsh', undefined, { items: [] })
    expect(screen.queryByRole('group', { name: '引用范围' })).toBeNull()
    expect(screen.queryByRole('button', { name: '全部' })).toBeNull()
    expect(screen.queryByRole('button', { name: '文件' })).toBeNull()
    expect(screen.queryByRole('button', { name: '会话' })).toBeNull()
    expect(screen.getByText('@@ 发送时将读取会话历史，占用模型上下文')).toBeTruthy()
  })

  it('passes the originating composer on a pointer menu pick', () => {
    const composerId = 'composer-b' as ComposerOccurrenceId
    const { onPick } = mount(openState(), new Map(), composerId)
    fireEvent.mouseDown(screen.getAllByRole('option')[0]!)
    expect(onPick).toHaveBeenCalledExactlyOnceWith('command', 0, 'pick', composerId)
  })

  it('renders null while closed and appears when the store opens', () => {
    const { menu, view } = mount(CLOSED)
    expect(view.container.childElementCount).toBe(0)
    act(() => { menu.set(openState()) })
    expect(screen.queryByRole('listbox')).not.toBeNull()
    act(() => { menu.set(CLOSED) })
    expect(view.container.childElementCount).toBe(0)
  })

  it('renders ready groups as option rows and pending groups as two skeleton rows', () => {
    mount(openState())
    const options = screen.getAllByRole('option')
    expect(options.map(o => o.textContent)).toEqual(['goalSet up a goal', 'plan'])
    // The icon token renders as an SVG glyph, not text.
    expect(options[0]?.querySelector('svg')).not.toBeNull()
    expect(options[1]?.querySelector('svg')).toBeNull()
    const status = screen.getByRole('status', { name: '正在加载…' })
    expect(status.children).toHaveLength(2)
  })

  it('renders a localized label as the title with the name as its alias, an icon component, and the description', () => {
    const Glyph = ({ size = 16 }: { size?: number | undefined }) => <svg data-glyph="plan" width={size} height={size} />
    mount(openState({
      groups: [{
        source: 'command',
        status: 'ready',
        items: [
          { name: 'plan', label: '计划', description: '进入或退出计划模式', icon: Glyph, section: '添加' },
          { name: 'file', label: 'File', section: '添加' },
        ],
      }],
    }))
    const options = screen.getAllByRole('option')
    expect(options.map(o => o.textContent)).toEqual(['计划plan进入或退出计划模式', 'File'])
    expect(options[0]?.querySelector('[data-glyph="plan"]')?.getAttribute('width')).toBe('14')
    // A label that is the name in another letter case renders no alias.
    expect(options[1]?.querySelectorAll('span')).toHaveLength(1)
    expect(screen.getAllByText('添加')).toHaveLength(1)
  })

  it('keeps an opted-out source title hidden while its candidates are pending', () => {
    mount(openState({
      groups: [{ source: 'reference', showGroupTitle: false, status: 'pending', items: [] }],
      highlight: null,
    }))
    expect(screen.queryByText('reference')).toBeNull()
    expect(screen.getByRole('status', { name: '正在加载…' })).toBeTruthy()
  })

  it('renders retained items instead of skeletons while a refinement is pending', () => {
    mount(openState({
      groups: [{ source: 'command', status: 'pending', items: [{ name: 'goal' }] }],
      highlight: null,
    }))
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['goal'])
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('titles each group with the localized source name, raw name for unknown sources, none for empty ready groups', () => {
    const { view } = mount(openState({
      groups: [
        { source: 'command', status: 'ready', items: [{ name: 'goal' }] },
        { source: 'hollow', status: 'ready', items: [] },
        { source: 'mystery', status: 'ready', items: [{ name: 'x' }] },
        { source: 'skill', status: 'pending', items: [] },
      ],
    }))
    expect(titles(view.container)).toEqual(['指令', 'mystery', '技能'])
  })

  it('renders contiguous candidate sections once without changing option indexes', () => {
    const { onPick } = mount(openState({
      groups: [{
        source: 'reference',
        status: 'ready',
        items: [
          { name: 'Folder · src/', section: '文件与文件夹' },
          { name: 'File · README.md', section: '文件与文件夹' },
          { name: 'Session · Research', section: '对话' },
        ],
      }],
      highlight: { source: 'reference', index: 0 },
    }))
    expect(screen.queryByText('reference')).toBeNull()
    expect(screen.getAllByText('文件与文件夹')).toHaveLength(1)
    expect(screen.getAllByText('对话')).toHaveLength(1)
    const options = screen.getAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual([
      'Folder · src/',
      'File · README.md',
      'Session · Research',
    ])
    fireEvent.mouseDown(options[2]!)
    expect(onPick).toHaveBeenCalledWith('reference', 2, 'pick', undefined)
  })

  it('renders the drill chevron only on drillable rows and routes its own action', () => {
    const { onPick } = mount(openState({
      groups: [{
        source: 'reference',
        status: 'ready',
        items: [
          { name: 'Folder · src/', drill: true },
          { name: 'File · README.md' },
        ],
      }],
      highlight: { source: 'reference', index: 0 },
    }))
    const chevrons = screen.getAllByRole('button', { name: '进入目录' })
    expect(chevrons).toHaveLength(1)
    // The chevron drills; the row body still settles the pick untouched.
    fireEvent.mouseDown(chevrons[0]!)
    expect(onPick).toHaveBeenCalledWith('reference', 0, 'drill', undefined)
    fireEvent.mouseDown(screen.getAllByRole('option')[0]!)
    expect(onPick).toHaveBeenCalledWith('reference', 0, 'pick', undefined)
  })

  it('exposes the highlight via aria-activedescendant and aria-selected', () => {
    mount(openState({ highlight: { source: 'command', index: 1 } }))
    const listbox = screen.getByRole('listbox')
    const options = screen.getAllByRole('option')
    expect(options[1]!.id).toBeTruthy()
    expect(listbox.getAttribute('aria-activedescendant')).toBe(options[1]!.id)
    expect(options[1]!.getAttribute('aria-selected')).toBe('true')
    expect(options[0]!.getAttribute('aria-selected')).toBe('false')
  })

  it('omits aria-activedescendant without a highlight', () => {
    mount(openState({ highlight: null }))
    expect(screen.getByRole('listbox').getAttribute('aria-activedescendant')).toBeNull()
  })

  it('scrolls the highlighted option into view when the highlight moves', () => {
    const { menu } = mount(openState())
    scrollIntoView.mockClear()
    act(() => { menu.set(openState({ highlight: { source: 'command', index: 1 } })) })
    const options = screen.getAllByRole('option')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(options[1])
  })

  it('caps the list height at the design maximum when the composer sits low enough', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ bottom: 800 } as DOMRect)
    mount(openState())
    expect(menuShell().style.maxHeight).toBe('400px')
  })

  it('clamps the list height to the space above the composer minus the header-clearing margin', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ bottom: 200 } as DOMRect)
    mount(openState())
    expect(menuShell().style.maxHeight).toBe('116px')
  })

  it('re-fits the height when the window resizes', () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    rect.mockReturnValue({ bottom: 800 } as DOMRect)
    mount(openState())
    expect(menuShell().style.maxHeight).toBe('400px')
    rect.mockReturnValue({ bottom: 100 } as DOMRect)
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(menuShell().style.maxHeight).toBe('16px')
  })

  it('shows the bottom overflow hint until the list reaches its final row', () => {
    mount(openState())
    const listbox = screen.getByRole('listbox')
    Object.defineProperties(listbox, {
      clientHeight: { configurable: true, value: 320 },
      scrollHeight: { configurable: true, value: 392 },
      scrollTop: { configurable: true, value: 0, writable: true },
    })
    fireEvent.scroll(listbox)
    expect(menuShell().hasAttribute('data-overflow-below')).toBe(true)
    listbox.scrollTop = 72
    fireEvent.scroll(listbox)
    expect(menuShell().hasAttribute('data-overflow-below')).toBe(false)
  })

  it('pointerdown outside the menu (no composer card ancestor) dismisses', () => {
    const { onDismiss } = mount(openState())
    fireEvent.pointerDown(document.body)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('pointerdown inside the list does not dismiss', () => {
    const { onDismiss } = mount(openState())
    fireEvent.pointerDown(screen.getAllByRole('option')[0]!)
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it('pointerdown inside the surrounding composer card does not dismiss; outside it does', () => {
    const menu = createSnapshotStore<MenuState>(openState())
    const onDismiss = vi.fn()
    render(
      <div data-composer-card="">
        <MenuView
          menu={menu}
          headers={createSnapshotStore<ReadonlyMap<string, readonly InputTriggerCrumb[]>>(new Map())}
          onReferenceScope={vi.fn()}
          onPick={vi.fn()}
          onCrumb={vi.fn()}
          onHover={vi.fn()}
          onDismiss={onDismiss}
          t={t}
        />
        <button type="button" data-testid="composer-button" />
      </div>,
    )
    fireEvent.pointerDown(screen.getByTestId('composer-button'))
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.pointerDown(document.body)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('closing the menu removes the dismiss listener', () => {
    const { menu, onDismiss } = mount(openState())
    act(() => { menu.set(CLOSED) })
    fireEvent.pointerDown(document.body)
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it('mousedown on a row picks (source, index) and prevents the focus steal', () => {
    const { onPick } = mount(openState())
    const options = screen.getAllByRole('option')
    const notPrevented = fireEvent.mouseDown(options[1]!)
    // fireEvent returns false when preventDefault was called.
    expect(notPrevented).toBe(false)
    expect(onPick).toHaveBeenCalledWith('command', 1, 'pick', undefined)
  })

  it('pointer motion over a row routes hover; the highlighted row stays silent', () => {
    const { onHover } = mount(openState())
    const options = screen.getAllByRole('option')
    fireEvent.mouseMove(options[1]!)
    expect(onHover).toHaveBeenCalledWith('command', 1)
    onHover.mockClear()
    // Index 0 already holds the highlight: no hover round-trip.
    fireEvent.mouseMove(options[0]!)
    expect(onHover).not.toHaveBeenCalled()
  })

  it('renders a source header as a breadcrumb above the list, current step last', () => {
    mount(openState(), new Map([['command', [
      { label: 'Workspace', value: 'root' },
      { label: 'src', value: 'src' },
      { label: 'module1', value: 'module1', current: true },
    ]]]))
    const nav = screen.getByRole('navigation', { name: '目录导航' })
    expect([...nav.querySelectorAll('button')].map(button => button.textContent))
      .toEqual(['Workspace', 'src', 'module1'])
    // The listbox holds options alone; the header is its sibling, not a row.
    expect(screen.getByRole('listbox').contains(nav)).toBe(false)
  })

  it('mousedown on a crumb routes (source, index) without stealing focus; the current step is inert', () => {
    const { onCrumb } = mount(openState(), new Map([['command', [
      { label: 'Workspace', value: 'root' },
      { label: 'src', value: 'src', current: true },
    ]]]))
    const crumbs = screen.getByRole('navigation', { name: '目录导航' }).querySelectorAll('button')
    expect(fireEvent.mouseDown(crumbs[0]!)).toBe(false)
    expect(onCrumb).toHaveBeenCalledWith('command', 0, undefined)
    onCrumb.mockClear()
    expect(crumbs[1]!.disabled).toBe(true)
    fireEvent.mouseDown(crumbs[1]!)
    expect(onCrumb).not.toHaveBeenCalled()
  })

  it('renders no header for a source that published no crumbs', () => {
    mount(openState())
    expect(screen.queryByRole('navigation')).toBeNull()
  })
})
