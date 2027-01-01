// @vitest-environment jsdom
/**
 * Inline projection of sent user text: decoration adds no block containers,
 * preserves whitespace, and folds wire session forms to their label.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { ComponentProps } from 'react'
import { UserText } from '../src/client/user-text/UserText.tsx'
import { UserTextRegistry } from '../src/client/conversation/user-text-registry.ts'
import { createUserTextFixture } from './user-text-component-fixture.client.tsx'

afterEach(cleanup)

function textView(
  text: string,
  labels: readonly string[] = [],
  slashNames: readonly string[] = [],
  slashKind: 'skill' | 'command' = 'skill',
  actions?: Parameters<typeof createUserTextFixture>[0],
) {
  const head = text.split(/\s/u, 1)[0]
  const command = slashNames.find(name => head === `/${name}`)
  const facts = {
    sessionLabels: labels,
    ...(slashKind === 'skill' ? { skillNames: slashNames }
      : { commands: command === undefined ? [] : [{ start: 0, end: command.length + 1, name: command }] }),
  }
  return createUserTextFixture(actions)({ text, facts, interactive: actions !== undefined })
}

const project = (
  text: string,
  labels: readonly string[] = [],
  slashNames: readonly string[] = [],
  slashKind: 'skill' | 'command' = 'skill',
) =>
  render(<div data-host>{textView(text, labels, slashNames, slashKind)}</div>).container.querySelector('[data-host]')!

describe('UserText projection', () => {
  it('retains complete original text, reports a cached matching failure once, and recovers', () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const registry = new UserTextRegistry(ctx)
    const cause = new Error('matching unavailable')
    registry.register({ id: 'session', order: 0, match: (text, from, context) => {
      if (from > 0) return undefined
      if (context.read('sessionLabels') === undefined) throw cause
      return { id: 'session', start: 0, end: text.length, data: { label: 'ready' } }
    } })
    const evaluate = registry.createEvaluator()
    const report = vi.fn()
    const renderSlot = vi.fn(() => <span>recognized output</span>)
    const text = '  complete /original\n@reference  '
    const props = {
      text, facts: {}, createUserTextEvaluator: () => evaluate,
      useUserTextRevision: selector => selector(registry.getSnapshot()),
      reportTransformFailure: report, renderSlot,
    } satisfies Partial<ComponentProps<typeof UserText>>
    const view = render(<UserText {...props as ComponentProps<typeof UserText>} />)
    expect(view.container.textContent).toBe(text)
    expect(renderSlot).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0]?.[0]).toMatchObject({ ruleId: 'session', cause })
    view.rerender(<UserText {...props as ComponentProps<typeof UserText>} facts={{ collapseWhitespace: false }} />)
    expect(view.container.textContent).toBe(text)
    expect(report).toHaveBeenCalledOnce()
    view.rerender(<UserText {...props as ComponentProps<typeof UserText>} facts={{ sessionLabels: ['ready'] }} />)
    expect(view.getByText('recognized output')).toBeTruthy()
    expect(renderSlot).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledOnce()
  })

  it('keeps decorated text inline and preserves whitespace between references', () => {
    const host = project('反反复复 /dsh-acp-test @执行几个命令测试', ['执行几个命令测试'], ['dsh-acp-test'])
    expect(host.querySelectorAll('div').length).toBe(0)
    expect(host.textContent).toBe('反反复复 /dsh-acp-test 执行几个命令测试')
    const chips = host.querySelectorAll('[data-ref-chip]')
    expect([...chips].map(c => c.getAttribute('data-ref-chip'))).toEqual(['skill', 'session'])
    // The whitespace between tokens survives as its own inline run.
    const runs = [...host.querySelectorAll('span')].filter(s =>
      s.childElementCount === 0 && !s.hasAttribute('data-ref-chip') && s.closest('[data-ref-chip]') === null)
    expect(runs.map(r => r.textContent)).toEqual(['反反复复 ', ' '])
  })

  it('recognizes admitted identity tags and escaped identity wires without recall facts', () => {
    const tag = '<session-identity>{"label":"Team ] @ops","sessionId":"abc"}</session-identity>'
    const host = project(`Notify ${tag} and @[Team \\] @ops](dsh-session-id:ImFiYyI)`, [])
    expect(host.textContent).toBe('Notify Team ] @ops and Team ] @ops')
    const chips = [...host.querySelectorAll('[data-ref-chip="session"]')]
    expect(chips.map(chip => [chip.getAttribute('data-session-mode'), chip.getAttribute('title')])).toEqual([
      ['identity', '@Team ] @ops'],
      ['identity', '@[Team \\] @ops](dsh-session-id:ImFiYyI)'],
    ])
    for (const chip of chips) {
      expect(chip.querySelectorAll('svg')).toHaveLength(1)
      expect(chip.querySelector('svg')?.getAttribute('fill')).toBe('none')
    }
  })

  it('folds the wire session form to its label with the session glyph', () => {
    const host = project('看看 @[查看并分析图片](dsh-session:InNlc3Npb24tNDM0) 的结论')
    const chip = host.querySelector('[data-ref-chip="session"]')!
    expect(chip.textContent).toBe('查看并分析图片')
    expect(chip.getAttribute('title')).toBe('@[查看并分析图片](dsh-session:InNlc3Npb24tNDM0)')
    expect(chip.getAttribute('data-session-mode')).toBe('context')
    expect(chip.querySelectorAll('svg')).toHaveLength(1)
    expect(chip.querySelector('svg')?.getAttribute('fill')).toBe('currentColor')
    expect(host.textContent).toBe('看看 查看并分析图片 的结论')
  })

  it('folds both remote targets without showing the delivery address or consuming adjacent prose', () => {
    const ref = '@DSH 修改协调者 [DSH session target: zr~89abcdef~zen-conversation-11111111-2222-4333-8444-555555555555]'
    for (const labels of [[], ['DSH', 'DSH 修改协调者']]) {
      const host = project(`请通知 ${ref} 你要做的修改，完成后再次通知 ${ref}，由其合入。`, labels)
      expect(host.textContent).toBe('请通知 DSH 修改协调者 你要做的修改，完成后再次通知 DSH 修改协调者，由其合入。')
      const chips = host.querySelectorAll('[data-ref-chip="session"]')
      expect([...chips].map(chip => chip.getAttribute('title'))).toEqual([ref, ref])
      expect([...chips].map(chip => chip.getAttribute('data-session-mode'))).toEqual(['identity', 'identity'])
    }
  })

  it('draws one mode-marked bubble per session reference without adding prefix text', () => {
    const identity = '@[身份会话](dsh-session-id:ImFiYyI)'
    const context = '@[快照会话](dsh-session:ImFiYyI)'
    const host = project(`前 ${identity} 与 ${context} 后`, ['身份会话', '快照会话'])
    expect(host.textContent).toBe('前 身份会话 与 快照会话 后')
    const chips = [...host.querySelectorAll('[data-ref-chip="session"]')]
    expect(chips.map(chip => [chip.getAttribute('data-session-mode'), chip.textContent, chip.getAttribute('title')])).toEqual([
      ['identity', '身份会话', identity],
      ['context', '快照会话', context],
    ])
    const svgs = chips.map((chip) => {
      const found = chip.querySelectorAll('svg')
      expect(found).toHaveLength(1)
      return found[0]
    })
    expect(svgs.map(svg => svg?.getAttribute('fill'))).toEqual(['none', 'currentColor'])
    expect([...(svgs[0]?.querySelectorAll('path') ?? [])].every(path => path.getAttribute('stroke') === 'currentColor')).toBe(true)
    expect(svgs[1]?.querySelector('path')?.getAttribute('fill-rule')).toBe('evenodd')
  })

  it('keeps unrelated mentions and invalid or unavailable targets visible', () => {
    const invalid = '[DSH session target: zr~invalid~id]'
    const unavailable = '[DSH session target unavailable from this Host]'
    const host = project(`@src/a.ts @协作 ${invalid} @其他 ${unavailable} @同步 [DSH session target: zr~89abcdef~session-b]`, ['协作', '其他'])
    expect(host.textContent).toBe(`a.ts 协作 ${invalid} 其他 ${unavailable} 同步`)
  })

  it('prefers the wire fold over the bare-token scan on the same range', () => {
    const host = project('@[a](dsh-session:x)', [])
    expect(host.querySelectorAll('[data-ref-chip]').length).toBe(1)
    expect(host.querySelector('[data-ref-chip="session"]')!.textContent).toBe('a')
  })

  it('decorates recall-associated labels, files, folders, and quoted paths', () => {
    const host = project('@会话一 说 @src/deep/file.txt 与 @dir/ 与 @"a b.md"', ['会话一'])
    const kinds = [...host.querySelectorAll('[data-ref-chip]')].map(c =>
      [c.getAttribute('data-ref-chip'), c.textContent])
    expect(kinds).toEqual([
      ['session', '会话一'],
      ['file', 'file.txt'],
      ['folder', 'dir'],
      ['file', 'a b.md'],
    ])
  })

  it('repeated recall labels decorate every occurrence once', () => {
    const host = project('@再看 前情 @再看', ['再看', '再看'])
    expect(host.querySelectorAll('[data-ref-chip="session"]').length).toBe(2)
  })

  it('keeps a punctuation-glued slash token plain and skips degenerate tokens', () => {
    // The host skill gesture ends at whitespace or the text end, so `/plan。`
    // never loads a skill; the bubble must not suggest otherwise.
    const host = project('用 /plan。 试试 @。', [], ['plan'])
    expect(host.querySelectorAll('[data-ref-chip]').length).toBe(0)
    expect(host.textContent).toBe('用 /plan。 试试 @。')
  })

  it('decorates a slash token only when the host resolved it as a skill in that step', () => {
    const bare = project('/123')
    expect(bare.querySelectorAll('[data-ref-chip]').length).toBe(0)
    expect(bare.textContent).toBe('/123')
    const unresolved = project('用 /plan 看看')
    expect(unresolved.querySelectorAll('[data-ref-chip]').length).toBe(0)
    const resolved = project('用 /plan 看看', [], ['plan'])
    expect([...resolved.querySelectorAll('[data-ref-chip]')].map(c => [c.getAttribute('data-ref-chip'), c.textContent]))
      .toEqual([['skill', '/plan']])
  })

  it('marks a resolved slash token as a command chip when the caller says so', () => {
    const host = project('/goal ship it\nsecond line', [], ['goal'], 'command')
    const chips = [...host.querySelectorAll('[data-ref-chip]')]
    expect(chips.map(c => [c.getAttribute('data-ref-chip'), c.textContent])).toEqual([['command', '/goal']])
    expect(host.textContent).toBe('/goal ship it\nsecond line')
  })

  it('leaves slash paths undecorated even for a resolved name: a /name token ends at whitespace', () => {
    const text = '测试一下ui，不用管我：\n/nfs-hg/xxx/yyy 与 /root-dir/ 和 /plan.md'
    const host = project(text, [], ['nfs-hg', 'root-dir', 'plan'])
    expect(host.querySelectorAll('[data-ref-chip]').length).toBe(0)
    expect(host.textContent).toBe(text)
  })

  it('prefers the longer recall label when one nests inside another', () => {
    const host = project('@会话一 收尾', ['会话', '会话一'])
    const chips = [...host.querySelectorAll('[data-ref-chip="session"]')]
    expect(chips.map(c => c.textContent)).toEqual(['会话一'])
    expect(host.textContent).toBe('会话一 收尾')
  })

  it('falls back to the raw quoted label when the path has no basename', () => {
    const host = project('看 @"/" 下面')
    const chip = host.querySelector('[data-ref-chip="folder"]')!
    expect(chip.textContent).toBe('"/"')
  })

  it('opens decoded files and loaded skills without activating session, folder, or command references', () => {
    const openFile = vi.fn()
    const openSkill = vi.fn()
    const view = render(<div>{textView(
      '@src/a.ts @"notes a.md" /review @history @dir/ @"dir a/"', ['history'], ['review'], 'skill',
      { openFile, openSkill },
    )}</div>)
    fireEvent.click(view.getByRole('button', { name: 'a.ts' }))
    fireEvent.click(view.getByRole('button', { name: 'notes a.md' }))
    fireEvent.click(view.getByRole('button', { name: '/review' }))
    expect(openFile.mock.calls).toEqual([['src/a.ts'], ['notes a.md']])
    expect(openSkill).toHaveBeenCalledWith('review')
    expect(view.container.querySelectorAll('button')).toHaveLength(3)
    const command = render(<div>{textView('/help', [], ['help'], 'command', { openFile, openSkill })}</div>)
    expect(command.container.querySelector('button')).toBeNull()
  })

  it('preserves text-selection gestures and keyboard activation', () => {
    const openFile = vi.fn()
    const view = render(<div>{textView('@notes.md', [], [], 'skill', { openFile, openSkill: vi.fn() })}</div>)
    const button = view.getByRole('button', { name: 'notes.md' })
    const selection = document.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(button)
    selection.addRange(range)
    fireEvent.click(button, { detail: 1 })
    expect(openFile).not.toHaveBeenCalled()
    fireEvent.click(button, { detail: 0 })
    expect(openFile).toHaveBeenCalledWith('notes.md')
    selection.removeAllRanges()
    openFile.mockClear()
    fireEvent.click(button, { detail: 2 })
    expect(openFile).not.toHaveBeenCalled()
  })

  it('renders undecorated text as one inline run', () => {
    const host = project('纯文本，无引用')
    expect(host.querySelectorAll('div').length).toBe(0)
    expect(host.querySelectorAll('[data-ref-chip]').length).toBe(0)
    expect(host.textContent).toBe('纯文本，无引用')
  })
})
