import { describe, expect, it, vi } from 'vitest'
import { initialShortcutConfig, normalizeBinding, parseShortcutDefinitions } from '../src/protocol.ts'
import type { NormalizedBinding, ShortcutBinding, ShortcutCommandId, ShortcutConfigSnapshot, ShortcutModifier,
  ShortcutPlatform, ShortcutProfile } from '../src/protocol.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ScopedShortcutCommand, ShortcutCommand, ShortcutContext, ShortcutFixedCommand, ShortcutGesture } from '../src/client/types.ts'

const id = (value: string): ShortcutCommandId => value as ShortcutCommandId
const targetId = id('demo.target')
const holderId = id('demo.holder')
const otherId = id('demo.other')
const peerId = id('demo.peer')
const context: ShortcutContext = { region: 'page', modal: null, target: null }
const profiles: readonly (readonly [ShortcutProfile, 'desktop' | 'web', ShortcutPlatform])[] = [
  ['desktop:macos', 'desktop', 'macos'], ['desktop:windows', 'desktop', 'windows'], ['desktop:linux', 'desktop', 'linux'],
  ['web:macos', 'web', 'macos'], ['web:windows', 'web', 'windows'], ['web:linux', 'web', 'linux'],
]
const platformOf: Record<ShortcutProfile, ShortcutPlatform> = { 'desktop:macos': 'macos', 'desktop:windows': 'windows',
  'desktop:linux': 'linux', 'web:macos': 'macos', 'web:windows': 'windows', 'web:linux': 'linux' }

const bind = (code: string, modifiers: ShortcutModifier[] = ['primary']): ShortcutBinding => ({ code, modifiers })
const mac = (code: string, modifiers?: ShortcutModifier[]): ShortcutCommand['defaults'] => ({ 'desktop:macos': bind(code, modifiers) })
const desktop = (code: string, modifiers?: ShortcutModifier[]): ShortcutCommand['defaults'] =>
  ({ 'desktop:macos': bind(code, modifiers), 'desktop:windows': bind(code, modifiers) })
const web = (code: string, modifiers: ShortcutModifier[] = ['primary', 'alt']): ShortcutCommand['defaults'] =>
  ({ 'web:macos': bind(code, modifiers), 'web:windows': bind(code, modifiers), 'web:linux': bind(code, modifiers) })
const handled = (commandId: ShortcutCommandId) => ({ status: 'handled' as const, commandId })
const norm = (profile: ShortcutProfile, binding: ShortcutBinding): NormalizedBinding => normalizeBinding(binding, platformOf[profile])
const catalogBinding = (registry: ShortcutRegistry, commandId: ShortcutCommandId) =>
  registry.catalog.getSnapshot().find(row => row.id === commandId)?.binding

function gestureFor(binding: ShortcutBinding, platform: ShortcutPlatform): ShortcutGesture {
  const { code, secondCode, modifiers } = normalizeBinding(binding, platform)
  const active = new Set(modifiers)
  return { code, ...(secondCode === undefined ? {} : { secondCode }), control: active.has('control'), alt: active.has('alt'),
    shift: active.has('shift'), meta: active.has('meta'), repeat: false, composing: false, defaultPrevented: false }
}

const press = (registry: ShortcutRegistry, binding: ShortcutBinding, platform: ShortcutPlatform = 'macos', consume = vi.fn()) =>
  registry.dispatch(gestureFor(binding, platform), context, consume)
const expectHandled = (registry: ShortcutRegistry, binding: ShortcutBinding, commandId: ShortcutCommandId,
  platform: ShortcutPlatform = 'macos'): void => { expect(press(registry, binding, platform)).toEqual(handled(commandId)) }
const expectPass = (registry: ShortcutRegistry, binding: ShortcutBinding, platform: ShortcutPlatform = 'macos'): void => {
  expect(press(registry, binding, platform).status).toBe('pass')
}
const expectRow = (registry: ShortcutRegistry, expected: { modified?: boolean; binding: NormalizedBinding | null },
  commandId = targetId): void => {
  expect(registry.catalog.getSnapshot().find(row => row.id === commandId)).toMatchObject(expected)
}

function command(name: string, defaults: ShortcutCommand['defaults'] = {}, run: () => void = vi.fn(),
  overrides: Partial<ShortcutCommand> = {}): ShortcutCommand {
  return { id: id(name), label: () => name, aliases: [], defaults, regions: ['page', 'editable'], modals: [],
    resolve: () => ({ status: 'handled', run }), ...overrides }
}

function contribute(registry: ShortcutRegistry, commandId: ShortcutCommandId,
  defaults: ShortcutCommand['defaults']): () => void {
  expect(typeof registry.contributeDefaults).toBe('function')
  return registry.contributeDefaults(commandId, defaults)
}
function contributeRaw(registry: ShortcutRegistry, defaults: unknown): () => void {
  expect(typeof registry.contributeDefaults).toBe('function')
  return registry.contributeDefaults(targetId, defaults as ShortcutCommand['defaults'])
}

const normalizeDefault = (defaults: ShortcutCommand['defaults'], profile: ShortcutProfile): NormalizedBinding | undefined => {
  const binding = defaults[profile]
  return binding === undefined ? undefined : norm(profile, binding)
}
const normalizedDefaults = (defaults: ShortcutCommand['defaults']): Record<ShortcutProfile, NormalizedBinding | undefined> => ({
  'desktop:macos': normalizeDefault(defaults, 'desktop:macos'), 'desktop:windows': normalizeDefault(defaults, 'desktop:windows'),
  'desktop:linux': normalizeDefault(defaults, 'desktop:linux'), 'web:macos': normalizeDefault(defaults, 'web:macos'),
  'web:windows': normalizeDefault(defaults, 'web:windows'), 'web:linux': normalizeDefault(defaults, 'web:linux'),
})
function effectiveDefaults(registry: ShortcutRegistry,
  commandId: ShortcutCommandId): Record<ShortcutProfile, NormalizedBinding | undefined> {
  const definition = registry.definitions().find(row => row.id === commandId)
  if (definition === undefined) throw new Error(`Missing definition for ${commandId}`)
  return normalizedDefaults(definition.defaults)
}
const expectDefaults = (registry: ShortcutRegistry, commandId: ShortcutCommandId,
  defaults: ShortcutCommand['defaults']): void => { expect(effectiveDefaults(registry, commandId)).toEqual(normalizedDefaults(defaults)) }
const expectDefault = (registry: ShortcutRegistry, commandId: ShortcutCommandId, profile: ShortcutProfile,
  binding: ShortcutBinding | undefined): void => {
  expect(effectiveDefaults(registry, commandId)[profile]).toEqual(binding === undefined ? undefined : norm(profile, binding))
}
const expectIpcDefinitions = (registry: ShortcutRegistry): void => {
  expect(() => parseShortcutDefinitions(registry.definitions())).not.toThrow()
}
const ready = (document: ShortcutConfigSnapshot['document']): ShortcutConfigSnapshot =>
  ({ ...initialShortcutConfig(), status: 'ready', document })
const inArrivalOrder = (contributeFirst: boolean, register: () => void, contributeDefaults: () => void): void => {
  if (contributeFirst) { contributeDefaults(); register() } else { register(); contributeDefaults() }
}

describe('default contributions', () => {
  it('keeps an absent target dormant, honors the original holder, and revalidates remounts', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const holderRun = vi.fn(), remountedRun = vi.fn(), finalRun = vi.fn()
    const offHolder = registry.register(command('demo.holder', mac('KeyU'), holderRun))
    const offContribution = contribute(registry, targetId, mac('KeyU'))
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual([holderId])
    expect(registry.definitions().map(row => row.id)).toEqual([holderId])
    expectHandled(registry, bind('KeyU'), holderId)
    expect(holderRun).toHaveBeenCalledOnce()
    expectPass(registry, bind('KeyJ'))

    const offTarget = registry.register(command('demo.target', mac('KeyT'), vi.fn()))
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual([holderId, targetId])
    expectRow(registry, { binding: norm('desktop:macos', bind('KeyT')) })
    expectHandled(registry, bind('KeyU'), holderId)
    expectHandled(registry, bind('KeyT'), targetId)
    offTarget()

    const offRemount = registry.register(command('demo.target', mac('KeyW'), remountedRun))
    offTarget()
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual([holderId, targetId])
    expectRow(registry, { binding: norm('desktop:macos', bind('KeyW')) })
    expectHandled(registry, bind('KeyU'), holderId)
    expectHandled(registry, bind('KeyW'), targetId)
    expect(remountedRun).toHaveBeenCalledOnce()

    offHolder()
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyU'))
    expectHandled(registry, bind('KeyU'), targetId)
    expectPass(registry, bind('KeyW'))
    expect(remountedRun).toHaveBeenCalledTimes(2)
    offRemount()

    const offFinal = registry.register(command('demo.target', mac('KeyX'), finalRun))
    offRemount()
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual([targetId])
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyU'))
    expectHandled(registry, bind('KeyU'), targetId)
    expect(finalRun).toHaveBeenCalledOnce()
    offContribution()
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyX'))
    expectHandled(registry, bind('KeyX'), targetId)
    expect(finalRun).toHaveBeenCalledTimes(2)
    offFinal()
  })

  it('produces the same catalog and definitions whether the contribution arrives before or after registration', () => {
    const original: ShortcutCommand['defaults'] = mac('KeyT')
    const contributed: ShortcutCommand['defaults'] = { ...mac('KeyJ'), 'desktop:windows': bind('KeyJ') }
    const before = new ShortcutRegistry('desktop', 'macos')
    const offBefore = contribute(before, targetId, contributed)
    before.register(command('demo.target', original))
    const after = new ShortcutRegistry('desktop', 'macos')
    after.register(command('demo.target', original))
    const offAfter = contribute(after, targetId, contributed)
    expect(before.definitions()).toEqual(after.definitions())
    expect(before.catalog.getSnapshot()).toEqual(after.catalog.getSnapshot())
    expectDefaults(before, targetId, contributed)
    expectIpcDefinitions(before)
    offBefore()
    offAfter()
  })

  it('merges contributed profiles, fills unbound profiles, and keeps all six environments IPC-parseable', () => {
    const original: ShortcutCommand['defaults'] = { 'desktop:macos': bind('KeyT'), 'web:linux': bind('KeyS', ['alt']) }
    const contributed: ShortcutCommand['defaults'] = {
      'desktop:macos': bind('KeyJ'), 'desktop:windows': bind('KeyJ'), 'desktop:linux': bind('KeyJ'),
      'web:macos': bind('KeyJ', ['primary', 'alt']), 'web:windows': bind('KeyJ', ['primary', 'alt']),
    }
    const baseline = normalizedDefaults(original)
    const expected = normalizedDefaults({ ...original, ...contributed })
    const originalSnapshot = JSON.stringify(original)
    for (const [profile, runtime, platform] of profiles) {
      const registry = new ShortcutRegistry(runtime, platform)
      registry.register(command('demo.target', original))
      expect(effectiveDefaults(registry, targetId)).toEqual(baseline)
      expect(catalogBinding(registry, targetId)).toEqual(baseline[profile] ?? null)
      const off = contribute(registry, targetId, contributed)
      expect(effectiveDefaults(registry, targetId)).toEqual(expected)
      expect(catalogBinding(registry, targetId)).toEqual(expected[profile] ?? null)
      expectIpcDefinitions(registry)
      expect(JSON.stringify(original)).toBe(originalSnapshot)
      const definitions = registry.definitions()
      const offEmpty = contribute(registry, targetId, {})
      expect(registry.definitions()).toEqual(definitions)
      expect(catalogBinding(registry, targetId)).toEqual(expected[profile] ?? null)
      offEmpty()
      off()
      expect(effectiveDefaults(registry, targetId)).toEqual(baseline)
    }
  })

  it('falls back only policy-invalid environments and never admits reserved or unsupported bindings', () => {
    const original: ShortcutCommand['defaults'] = { 'desktop:linux': bind('KeyT') }
    const otherDefaults: ShortcutCommand['defaults'] = { ...desktop('KeyO'), 'desktop:linux': bind('KeyO'), ...web('KeyO') }
    const contributed: ShortcutCommand['defaults'] = { ...desktop('KeyJ'), 'desktop:linux': bind('KeyC'),
      'web:macos': bind('KeyN'), 'web:windows': bind('KeyN'), 'web:linux': bind('KeyC') }
    const expected = normalizedDefaults({ ...desktop('KeyJ'), 'desktop:linux': bind('KeyT') })
    const otherExpected = normalizedDefaults(otherDefaults)
    for (const [profile, runtime, platform] of profiles) {
      const registry = new ShortcutRegistry(runtime, platform)
      const targetRun = vi.fn(), otherRun = vi.fn()
      registry.register(command('demo.target', original, targetRun))
      registry.register(command('demo.other', otherDefaults, otherRun))
      const off = contribute(registry, targetId, contributed)
      expect(effectiveDefaults(registry, targetId)).toEqual(expected)
      expect(effectiveDefaults(registry, otherId)[profile]).toEqual(otherExpected[profile])
      expectIpcDefinitions(registry)
      expect(catalogBinding(registry, targetId)).toEqual(expected[profile] ?? null)
      if (runtime === 'desktop' && platform === 'linux') {
        const consume = vi.fn()
        expect(registry.dispatch(gestureFor(bind('KeyC'), 'linux'), context, consume).status).toBe('pass')
        expect(consume).not.toHaveBeenCalled()
        expectHandled(registry, bind('KeyT'), targetId, 'linux')
        expectHandled(registry, bind('KeyO'), otherId, 'linux')
        expect(targetRun).toHaveBeenCalledOnce()
        expect(otherRun).toHaveBeenCalledOnce()
      }
      if (runtime === 'web' && platform === 'macos') {
        expectPass(registry, bind('KeyN'))
        expectPass(registry, bind('KeyO'))
        expect(otherRun).not.toHaveBeenCalled()
        expectHandled(registry, bind('KeyO', ['primary', 'alt']), otherId)
        expect(targetRun).not.toHaveBeenCalled()
        expect(otherRun).toHaveBeenCalledOnce()
      }
      off()
    }
  })

  it('falls back a conflicting environment independently of order and restores it on removal', () => {
    const targetOriginal: ShortcutCommand['defaults'] = desktop('KeyT')
    const holderOriginal: ShortcutCommand['defaults'] = { 'desktop:macos': bind('KeyU'), 'desktop:windows': bind('KeyW') }
    const contributed: ShortcutCommand['defaults'] = { 'desktop:macos': bind('KeyU'), 'desktop:windows': bind('KeyJ') }
    const orders = [
      ['target', 'holder', 'contribution'],
      ['contribution', 'holder', 'target'],
    ] as const
    for (const order of orders) {
      const registry = new ShortcutRegistry('desktop', 'macos')
      const targetRun = vi.fn(), holderRun = vi.fn()
      let off: () => void = () => {}
      const steps = {
        target: () => registry.register(command('demo.target', targetOriginal, targetRun)),
        holder: () => registry.register(command('demo.holder', holderOriginal, holderRun)),
        contribution: () => { off = contribute(registry, targetId, contributed) },
      }
      for (const step of order) steps[step]()
      expectDefaults(registry, targetId, { 'desktop:macos': bind('KeyT'), 'desktop:windows': bind('KeyJ') })
      expectDefaults(registry, holderId, holderOriginal)
      expectIpcDefinitions(registry)
      expectHandled(registry, bind('KeyU'), holderId)
      expect(holderRun).toHaveBeenCalledOnce()
      expectPass(registry, bind('KeyJ'))
      expectHandled(registry, bind('KeyT'), targetId)
      expect(targetRun).toHaveBeenCalledOnce()
      off()
      expectDefault(registry, targetId, 'desktop:windows', bind('KeyT'))
    }
  })

  it('falls back a contributed binding reserved by a fixed action and restores it when the fixed action unloads', () => {
    const fixedId = id('demo.fixed')
    const fixedBinding = bind('KeyU')
    const original: ShortcutCommand['defaults'] = desktop('KeyT')
    const contributed: ShortcutCommand['defaults'] = { 'desktop:macos': bind('KeyU'), 'desktop:windows': bind('KeyJ') }
    for (const contributeFirst of [true, false]) {
      const registry = new ShortcutRegistry('desktop', 'macos')
      const targetRun = vi.fn()
      let offFixed: () => void = () => {}
      let offContribution: () => void = () => {}
      inArrivalOrder(contributeFirst,
        () => { offFixed = registry.registerFixed({ id: fixedId, label: () => 'Fixed', keys: ['U'],
          bindings: [fixedBinding], group: 'menus' }) },
        () => { offContribution = contribute(registry, targetId, contributed) })
      registry.register(command('demo.target', original, targetRun))
      expectDefaults(registry, targetId, { 'desktop:macos': bind('KeyT'), 'desktop:windows': bind('KeyJ') })
      expect(registry.definitions().find(row => row.id === fixedId))
        .toEqual({ id: fixedId, defaults: {}, fixed: [fixedBinding] })
      expect(registry.fixedCatalog.getSnapshot()).toEqual([{ id: fixedId, label: 'Fixed', keys: ['U'],
        bindings: [norm('desktop:macos', fixedBinding)], group: 'menus' }])
      expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual([targetId])
      expectRow(registry, { binding: norm('desktop:macos', bind('KeyT')) })
      expectIpcDefinitions(registry)
      expectPass(registry, bind('KeyU'))
      expectHandled(registry, bind('KeyT'), targetId)
      expect(targetRun).toHaveBeenCalledOnce()
      offFixed()
      expectDefault(registry, targetId, 'desktop:macos', bind('KeyU'))
      expectRow(registry, { binding: norm('desktop:macos', bind('KeyU')) })
      expectHandled(registry, bind('KeyU'), targetId)
      expect(targetRun).toHaveBeenCalledTimes(2)
      offContribution()
    }
  })

  it('resolves competing contributions of different commands independently per environment and order-independently', () => {
    const targetOriginal: ShortcutCommand['defaults'] = desktop('KeyT')
    const peerOriginal: ShortcutCommand['defaults'] = desktop('KeyB')
    const targetContribution: ShortcutCommand['defaults'] = desktop('KeyJ')
    const peerContribution: ShortcutCommand['defaults'] = { 'desktop:macos': bind('KeyJ'), 'desktop:windows': bind('KeyK') }
    const variants = [
      { order: ['target', 'peer', 'targetContribution', 'peerContribution'], remove: ['peer', 'target'] },
      { order: ['peerContribution', 'targetContribution', 'peer', 'target'], remove: ['target', 'peer'] },
    ] as const
    for (const { order, remove } of variants) {
      const registry = new ShortcutRegistry('desktop', 'macos')
      const targetRun = vi.fn(), peerRun = vi.fn()
      let offTarget: () => void = () => {}
      let offPeer: () => void = () => {}
      const steps = {
        target: () => registry.register(command('demo.target', targetOriginal, targetRun)),
        peer: () => registry.register(command('demo.peer', peerOriginal, peerRun)),
        targetContribution: () => { offTarget = contribute(registry, targetId, targetContribution) },
        peerContribution: () => { offPeer = contribute(registry, peerId, peerContribution) },
      }
      for (const step of order) steps[step]()
      expectDefaults(registry, targetId, { 'desktop:macos': bind('KeyT'), 'desktop:windows': bind('KeyJ') })
      expectDefaults(registry, peerId, { 'desktop:macos': bind('KeyB'), 'desktop:windows': bind('KeyK') })
      expectIpcDefinitions(registry)
      expectPass(registry, bind('KeyJ'))
      expectHandled(registry, bind('KeyT'), targetId)
      expectHandled(registry, bind('KeyB'), peerId)
      expect(targetRun).toHaveBeenCalledOnce()
      expect(peerRun).toHaveBeenCalledOnce()
      const removeFirst = remove[0] === 'peer' ? offPeer : offTarget
      const removeSecond = remove[0] === 'peer' ? offTarget : offPeer
      const restored = remove[0] === 'peer' ? targetId : peerId
      removeFirst()
      expectDefault(registry, restored, 'desktop:macos', bind('KeyJ'))
      removeSecond()
      expectDefaults(registry, targetId, targetOriginal)
      expectDefaults(registry, peerId, peerOriginal)
    }
  })

  it('suspends all contributions for a command with multiple providers and restores the remaining one after disposal', () => {
    const original: ShortcutCommand['defaults'] = mac('KeyT')
    const providerA: ShortcutCommand['defaults'] = mac('KeyJ')
    const providerB: ShortcutCommand['defaults'] = { 'desktop:windows': bind('KeyK') }
    for (const order of [['a', 'b'], ['b', 'a']] as const) {
      const registry = new ShortcutRegistry('desktop', 'macos')
      registry.register(command('demo.target', original))
      let offA: () => void = () => {}
      let offB: () => void = () => {}
      for (const provider of order) {
        if (provider === 'a') offA = contribute(registry, targetId, providerA)
        else offB = contribute(registry, targetId, providerB)
      }
      expectDefaults(registry, targetId, original)
      expectRow(registry, { binding: norm('desktop:macos', bind('KeyT')) })
      expectPass(registry, bind('KeyJ'))
      expectIpcDefinitions(registry)
      offA()
      expectDefaults(registry, targetId, { 'desktop:macos': bind('KeyT'), 'desktop:windows': bind('KeyK') })
      const afterDispose = registry.catalog.getSnapshot()
      offA()
      expect(registry.catalog.getSnapshot()).toEqual(afterDispose)
      offB()
      expectDefaults(registry, targetId, original)
      offB()
    }

    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(command('demo.target', original))
    const offFirst = contribute(registry, targetId, providerA)
    offFirst()
    const offSecond = contribute(registry, targetId, mac('KeyV'))
    offFirst()
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyV'))
    offSecond()
    expectDefaults(registry, targetId, original)
    offSecond()
  })

  it('rejects malformed contributions atomically without disturbing commands or existing contributions', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const targetRun = vi.fn(), otherRun = vi.fn()
    registry.register(command('demo.target', mac('KeyT'), targetRun))
    registry.register(command('demo.other', mac('KeyO'), otherRun))
    const offValid = contribute(registry, targetId, mac('KeyJ'))
    const definitions = registry.definitions()
    const catalog = registry.catalog.getSnapshot()
    const changed = vi.fn()
    registry.catalog.subscribe(changed)
    const binding = bind('KeyK')
    const invalidInputs: readonly unknown[] = [
      null, undefined, 'KeyJ', [], { 'desktop:android': binding }, { desktop: binding },
      { 'desktop:macos': null }, { 'desktop:macos': { code: 'Unidentified', modifiers: ['primary'] } },
      { 'desktop:macos': { code: 'KeyJ' } }, { 'desktop:macos': { code: 'KeyJ', modifiers: 'primary' } },
      { 'desktop:macos': { code: 'KeyJ', modifiers: ['bogus'] } },
      { 'desktop:macos': { code: 'KeyJ', modifiers: ['primary'], extra: true } },
      { 'desktop:macos': { code: 'KeyJ', secondCode: 'KeyJ', modifiers: ['primary'] } },
      { 'desktop:macos': binding, scope: 'demo.menu' },
      { 'desktop:macos': binding, resolve: () => ({ status: 'pass' }) },
      { 'desktop:macos': binding, dispatch: 'local' },
      { 'desktop:macos': binding, fixed: [binding] },
    ]
    for (const invalid of invalidInputs) expect(() => contributeRaw(registry, invalid)).toThrow()
    expect(registry.definitions()).toEqual(definitions)
    expect(registry.catalog.getSnapshot()).toEqual(catalog)
    expect(changed).not.toHaveBeenCalled()
    expectIpcDefinitions(registry)
    expectHandled(registry, bind('KeyJ'), targetId)
    expect(targetRun).toHaveBeenCalledOnce()
    expectHandled(registry, bind('KeyO'), otherId)
    expect(otherRun).toHaveBeenCalledOnce()
    offValid()
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyT'))
  })

  it('copies contribution bindings and never mutates the command original defaults', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const frozenModifiers: readonly ShortcutModifier[] = ['primary']
    const originalBinding: ShortcutBinding = Object.freeze({ code: 'KeyT', modifiers: Object.freeze(frozenModifiers) })
    const originalDefaults: ShortcutCommand['defaults'] = Object.freeze({ 'desktop:macos': originalBinding })
    const targetRun = vi.fn()
    const target = command('demo.target', originalDefaults, targetRun)
    registry.register(target)
    const modifiers: ShortcutModifier[] = ['primary']
    const contributionBinding: { code: string; modifiers: ShortcutModifier[] } = { code: 'KeyJ', modifiers }
    const contribution: Partial<Record<ShortcutProfile, { code: string; modifiers: ShortcutModifier[] }>> = {
      'desktop:macos': contributionBinding,
    }
    const off = contribute(registry, targetId, contribution)
    modifiers.push('shift')
    contributionBinding.code = 'KeyZ'
    contribution['desktop:windows'] = { code: 'KeyZ', modifiers: ['alt'] }
    delete contribution['desktop:macos']
    expectRow(registry, { binding: norm('desktop:macos', bind('KeyJ')) })
    expect(registry.catalog.getSnapshot()[0]?.keys).toEqual(['⌘', 'J'])
    expectDefaults(registry, targetId, mac('KeyJ'))
    expectHandled(registry, bind('KeyJ'), targetId)
    expect(targetRun).toHaveBeenCalledOnce()
    expectPass(registry, bind('KeyZ'))
    expect(targetRun).toHaveBeenCalledOnce()
    expect(JSON.stringify(target.defaults)).toBe(JSON.stringify(originalDefaults))
    off()
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyT'))

    const frozenRegistry = new ShortcutRegistry('desktop', 'macos')
    frozenRegistry.register(command('demo.target', {}))
    const frozenDefault: ShortcutBinding = Object.freeze({ code: 'KeyJ', modifiers: Object.freeze(frozenModifiers) })
    const frozenContribution: ShortcutCommand['defaults'] = Object.freeze({ 'desktop:macos': frozenDefault })
    const offFrozen = contribute(frozenRegistry, targetId, frozenContribution)
    expectDefault(frozenRegistry, targetId, 'desktop:macos', bind('KeyJ'))
    offFrozen()
  })

  it('ignores contributions for fixed and scoped commands in either arrival order', () => {
    const fixedId = id('demo.fixed')
    const fixedBinding = bind('KeyU')
    const fixed: ShortcutFixedCommand = { id: fixedId, label: () => 'Fixed', keys: ['U'], bindings: [fixedBinding], group: 'menus' }
    const scopedId = id('demo.scoped')
    const scopedDefault = bind('KeyD')
    const scoped: ScopedShortcutCommand = {
      id: scopedId, label: () => 'Scoped', aliases: [], defaults: { 'desktop:macos': scopedDefault },
      dispatch: 'local', regions: ['page', 'editable'], modals: [], scope: 'demo.menu', scopeLabel: () => 'Menu',
      resolve: () => ({ status: 'handled', run: () => {} }),
    }
    for (const contributeFirst of [true, false]) {
      const registry = new ShortcutRegistry('desktop', 'macos')
      let offFixed: () => void = () => {}
      let offFixedContribution: () => void = () => {}
      inArrivalOrder(contributeFirst,
        () => { offFixed = registry.registerFixed(fixed) },
        () => { offFixedContribution = contribute(registry, fixedId, mac('KeyJ')) })
      expect(registry.definitions()).toEqual([{ id: fixedId, defaults: {}, fixed: [fixedBinding] }])
      expect(registry.catalog.getSnapshot()).toEqual([])
      expect(registry.fixedCatalog.getSnapshot()).toEqual([{ id: fixedId, label: 'Fixed', keys: ['U'],
        bindings: [norm('desktop:macos', fixedBinding)], group: 'menus' }])
      expectPass(registry, bind('KeyJ'))
      offFixed()
      expect(registry.definitions()).toEqual([])
      expect(registry.catalog.getSnapshot()).toEqual([])
      offFixedContribution()

      const scopedRegistry = new ShortcutRegistry('desktop', 'macos')
      let offScoped: () => void = () => {}
      let offScopedContribution: () => void = () => {}
      inArrivalOrder(contributeFirst,
        () => { offScoped = scopedRegistry.registerScoped(scoped) },
        () => { offScopedContribution = contribute(scopedRegistry, scopedId, mac('KeyJ')) })
      expect(scopedRegistry.definitions()).toEqual([{ id: scopedId, defaults: scoped.defaults, dispatch: 'local',
        scope: 'demo.menu' }])
      expect(scopedRegistry.catalog.getSnapshot()[0]).toMatchObject({
        binding: norm('desktop:macos', scopedDefault), scope: 'demo.menu', scopeLabel: 'Menu',
      })
      expectIpcDefinitions(scopedRegistry)
      offScoped()
      offScopedContribution()
      expect(scopedRegistry.catalog.getSnapshot()).toEqual([])
    }
  })

  it('keeps explicit overrides and unbindings ahead of contributions and restores the active default on reset', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(command('demo.target', mac('KeyT')))
    const offJ = contribute(registry, targetId, mac('KeyJ'))
    expectRow(registry, { modified: false, binding: norm('desktop:macos', bind('KeyJ')) })
    expect(registry.config.getSnapshot().document).toEqual({ schemaVersion: 1, profiles: {} })
    registry.configure(ready({ schemaVersion: 2, profiles: { 'desktop:macos': { [targetId]: bind('KeyV') } } }))
    expectRow(registry, { modified: true, binding: norm('desktop:macos', bind('KeyV')) })
    expectHandled(registry, bind('KeyV'), targetId)
    expectPass(registry, bind('KeyJ'))
    offJ()
    const offK = contribute(registry, targetId, mac('KeyK'))
    expectRow(registry, { modified: true, binding: norm('desktop:macos', bind('KeyV')) })
    expectHandled(registry, bind('KeyV'), targetId)
    expectPass(registry, bind('KeyK'))
    registry.configure(ready({ schemaVersion: 2, profiles: { 'desktop:macos': { [targetId]: null } } }))
    expectRow(registry, { modified: true, binding: null })
    expectPass(registry, bind('KeyK'))
    expectPass(registry, bind('KeyV'))
    registry.configure(ready({ schemaVersion: 2, profiles: { 'desktop:macos': {} } }))
    expectRow(registry, { modified: false, binding: norm('desktop:macos', bind('KeyK')) })
    expectHandled(registry, bind('KeyK'), targetId)
    offK()
    expectRow(registry, { modified: false, binding: norm('desktop:macos', bind('KeyT')) })
  })

  it('does not recompute command definitions or labels while dispatching keyboard input', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const label = vi.fn(() => 'Target')
    const run = vi.fn()
    registry.register(command('demo.target', mac('KeyT'), run, { label }))
    const off = contribute(registry, targetId, mac('KeyJ'))
    const snapshot = registry.catalog.getSnapshot()
    const definitions = vi.spyOn(registry, 'definitions')
    label.mockClear()
    for (let index = 0; index < 25; index++) {
      expectHandled(registry, bind('KeyJ'), targetId)
      expectPass(registry, bind('KeyZ'))
    }
    expect(run).toHaveBeenCalledTimes(25)
    expect(definitions).not.toHaveBeenCalled()
    expect(label).not.toHaveBeenCalled()
    expect(registry.catalog.getSnapshot()).toBe(snapshot)
    off()
  })

  it('keeps duplicate-id and original-default registration checks while contributions are active', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(command('demo.target', mac('KeyT')))
    const off = contribute(registry, targetId, mac('KeyJ'))
    expect(() => registry.register(command('demo.target', mac('KeyK')))).toThrow(/Duplicate/)
    expect(() => registry.register(command('demo.other', mac('KeyT')))).toThrow(/Conflicting/)
    expect(registry.catalog.getSnapshot().map(row => row.id)).toEqual([targetId])
    expectDefault(registry, targetId, 'desktop:macos', bind('KeyJ'))
    expectIpcDefinitions(registry)
    off()
  })

  describe('invalid contribution candidates', () => {
    it('does not let a policy-invalid remote proposal displace a legal local Ctrl+W contribution', () => {
      const localId = id('demo.local')
      const remoteId = id('demo.remote')
      const localContribution: ShortcutCommand['defaults'] = { 'web:macos': bind('KeyW', ['control']) }
      const remoteOriginal: ShortcutCommand['defaults'] = { 'web:macos': bind('KeyT', ['primary', 'alt']) }
      const orders = [
        ['local', 'remote', 'localContribution', 'remoteContribution'],
        ['remoteContribution', 'localContribution', 'remote', 'local'],
      ] as const
      for (const order of orders) {
        const registry = new ShortcutRegistry('web', 'macos')
        const localRun = vi.fn(), remoteRun = vi.fn()
        let offLocal: () => void = () => {}
        let offRemote: () => void = () => {}
        const steps = {
          local: () => registry.register(command('demo.local', {}, localRun, { dispatch: 'local' })),
          remote: () => registry.register(command('demo.remote', remoteOriginal, remoteRun)),
          localContribution: () => { offLocal = contribute(registry, localId, localContribution) },
          remoteContribution: () => { offRemote = contribute(registry, remoteId, localContribution) },
        }
        for (const step of order) steps[step]()
        expectDefaults(registry, localId, localContribution)
        expectDefaults(registry, remoteId, remoteOriginal)
        expectIpcDefinitions(registry)
        expectRow(registry, { binding: norm('web:macos', bind('KeyW', ['control'])) }, localId)
        expectRow(registry, { binding: norm('web:macos', bind('KeyT', ['primary', 'alt'])) }, remoteId)
        expectHandled(registry, bind('KeyW', ['control']), localId)
        expect(localRun).toHaveBeenCalledOnce()
        expect(remoteRun).not.toHaveBeenCalled()
        expectHandled(registry, bind('KeyT', ['primary', 'alt']), remoteId)
        expect(remoteRun).toHaveBeenCalledOnce()
        offRemote()
        offLocal()
      }
    })

    it('does not let a chord blocked by an original default displace a single-key proposal', () => {
      const chordId = id('demo.chord')
      const singleId = id('demo.single')
      const chordBinding: ShortcutBinding = { code: 'KeyA', secondCode: 'KeyB', modifiers: ['primary'] }
      const orders = [
        ['holder', 'chord', 'single', 'chordContribution', 'singleContribution'],
        ['singleContribution', 'chordContribution', 'single', 'chord', 'holder'],
      ] as const
      for (const order of orders) {
        const registry = new ShortcutRegistry('desktop', 'macos')
        const holderRun = vi.fn(), chordRun = vi.fn(), singleRun = vi.fn()
        let offChord: () => void = () => {}
        let offSingle: () => void = () => {}
        const steps = {
          holder: () => registry.register(command('demo.holder', mac('KeyA'), holderRun)),
          chord: () => registry.register(command('demo.chord', mac('KeyD'), chordRun)),
          single: () => registry.register(command('demo.single', {}, singleRun)),
          chordContribution: () => { offChord = contribute(registry, chordId, { 'desktop:macos': chordBinding }) },
          singleContribution: () => { offSingle = contribute(registry, singleId, mac('KeyB')) },
        }
        for (const step of order) steps[step]()
        expectDefaults(registry, singleId, mac('KeyB'))
        expectDefaults(registry, chordId, mac('KeyD'))
        expectDefaults(registry, holderId, mac('KeyA'))
        expectIpcDefinitions(registry)
        expectRow(registry, { binding: norm('desktop:macos', bind('KeyB')) }, singleId)
        expectRow(registry, { binding: norm('desktop:macos', bind('KeyD')) }, chordId)
        expectHandled(registry, bind('KeyB'), singleId)
        expectHandled(registry, bind('KeyA'), holderId)
        expectHandled(registry, bind('KeyD'), chordId)
        expect(holderRun).toHaveBeenCalledOnce()
        expect(singleRun).toHaveBeenCalledOnce()
        expect(chordRun).toHaveBeenCalledOnce()
        offChord()
        offSingle()
        expectDefaults(registry, singleId, {})
      }
    })
  })
})
