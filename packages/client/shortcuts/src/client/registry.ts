/** Command registration, normalized default bindings, and synchronous dispatch. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindingIssue, bindingKey, bindingsConflict, effectiveShortcuts, initialShortcutConfig, isShortcutScope,
  isWebBindingAllowed, normalizeBinding, overlappingBindings, parseBinding, presentBinding,
  resolveShortcutDefault } from '../protocol.ts'
import type { NormalizedBinding, ShortcutBinding, ShortcutCommandId, ShortcutConfigSnapshot, ShortcutDefinition,
  ShortcutPlatform, ShortcutProfile, ShortcutRuntime } from '../protocol.ts'
import type { ScopedShortcutCommand, ShortcutCatalogEntry, ShortcutCommand, ShortcutContext, ShortcutGesture,
  ShortcutFixedCommand, ShortcutFixedCatalogEntry } from './types.ts'

const shortcutRuntimes = ['desktop', 'web'] as const
const shortcutPlatforms = ['macos', 'windows', 'linux'] as const
const profilePattern = /^(desktop|web):(macos|windows|linux)$/u

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isShortcutProfile = (value: string): value is ShortcutProfile => profilePattern.test(value)

function copyBinding(binding: ShortcutBinding): ShortcutBinding {
  return { code: binding.code, ...(binding.secondCode === undefined ? {} : { secondCode: binding.secondCode }),
    modifiers: [...binding.modifiers] }
}

function parseContributionDefaults(value: unknown): Partial<Record<ShortcutProfile, ShortcutBinding>> {
  if (!isRecord(value)) throw new Error('Invalid shortcut defaults')
  const defaults: Partial<Record<ShortcutProfile, ShortcutBinding>> = {}
  for (const [profile, candidate] of Object.entries(value)) {
    if (!isShortcutProfile(profile)) throw new Error('Invalid shortcut profile')
    const binding = parseBinding(candidate)
    if (binding === null) throw new Error('Invalid shortcut default')
    defaults[profile] = copyBinding(binding)
  }
  return defaults
}

/** Dispatch consumption is independent of later business-operation success. */
type ShortcutDispatch = { status: 'handled'; commandId: ShortcutCommandId }
  | { status: 'blocked'; commandId: ShortcutCommandId; reason: string }
  | { status: 'pass' }

type FocusOwner = Pick<ScopedShortcutCommand, 'scope' | 'scopeLabel'>

interface ShortcutRegistration {
  readonly command: ShortcutCommand
  readonly definition: ShortcutDefinition
  readonly scoped?: FocusOwner
}

type ContributedDefaults = Readonly<Partial<Record<ShortcutProfile, ShortcutBinding>>>

interface ContributionCandidate {
  readonly definition: ShortcutDefinition
  readonly contributed: ContributedDefaults
  readonly effective: Partial<Record<ShortcutProfile, ShortcutBinding>>
}

interface ContributionProposal {
  readonly candidate: ContributionCandidate
  readonly binding: ShortcutBinding
  readonly normalized: NormalizedBinding
}

/** Application command registry; adapters own event listeners, feature plugins own actions. */
export class ShortcutRegistry {
  private readonly commands = new Map<ShortcutCommandId, ShortcutRegistration>()
  private readonly contributions = new Map<ShortcutCommandId, Set<ContributedDefaults>>()
  private readonly scopedBindings = new Map<string, Map<string, ShortcutCommand>>()
  private readonly fixedCommands = new Map<ShortcutCommandId, ShortcutFixedCommand>()
  private readonly conflicts = new Map<string, ShortcutCommand>()
  private readonly bindings = new Map<string, ShortcutCommand>()
  private readonly state
  /** Effective localized rows derived from the accepted configuration. */
  readonly catalog
  /** Accepted preferences and visible read diagnostics. */
  readonly config
  /** Fixed local operations whose owning plugins are mounted. */
  readonly fixedCatalog = createSnapshotStore<readonly ShortcutFixedCatalogEntry[]>([])

  constructor(readonly runtime: ShortcutRuntime, readonly platform: ShortcutPlatform,
    config: ShortcutConfigSnapshot = { ...initialShortcutConfig(), status: 'ready' }) {
    this.state = createSnapshotStore<{ catalog: readonly ShortcutCatalogEntry[]; config: ShortcutConfigSnapshot }>({ catalog: [], config })
    this.catalog = { getSnapshot: () => this.state.getSnapshot().catalog,
      subscribe: (listener: () => void) => this.state.subscribe(listener) }
    this.config = { getSnapshot: () => this.state.getSnapshot().config,
      subscribe: (listener: () => void) => this.state.subscribe(listener) }
  }

  /**
   * Return the serializable active catalog for storage validation.
   * @returns definitions without callbacks or localized labels.
   */
  definitions(): readonly ShortcutDefinition[] {
    const contributed = this.contributions.size === 0 ? undefined : this.contributedDefaults()
    return [...[...this.commands.values()].map(({ definition, scoped }) => {
      const defaults = scoped === undefined ? contributed?.get(definition.id) : undefined
      return defaults === undefined ? { ...definition } : { ...definition, defaults }
    }),
    ...[...this.fixedCommands.values()].map(({ id, bindings }) => ({ id, defaults: {}, fixed: bindings }))]
  }

  /**
   * Contribute default bindings for another ordinary editable command; fixed and scoped commands ignore them.
   * @param id - target command identifier.
   * @param defaults - serializable per-profile bindings copied before use.
   * @returns idempotent disposer removing only this contribution.
   */
  contributeDefaults(id: ShortcutCommandId, defaults: ShortcutCommand['defaults']): () => void {
    // Command identifiers share the namespaced format enforced for scopes and IPC definitions.
    if (!isShortcutScope(id)) throw new Error('Invalid shortcut command')
    const contribution = parseContributionDefaults(defaults)
    if (Object.keys(contribution).length === 0) return () => {}
    const current = this.contributions.get(id)
    if (current === undefined) this.contributions.set(id, new Set([contribution]))
    else current.add(contribution)
    if (this.hasOrdinaryCommand(id)) this.refreshLabels()
    return () => {
      const contributions = this.contributions.get(id)
      if (contributions === undefined || !contributions.delete(contribution)) return
      if (contributions.size === 0) this.contributions.delete(id)
      if (this.hasOrdinaryCommand(id)) this.refreshLabels()
    }
  }

  private hasOrdinaryCommand(id: ShortcutCommandId): boolean {
    const registration = this.commands.get(id)
    return registration !== undefined && registration.scoped === undefined
  }

  private contributedDefaults(): Map<ShortcutCommandId, ShortcutDefinition['defaults']> {
    const candidates: ContributionCandidate[] = []
    for (const registration of this.commands.values()) {
      if (registration.scoped !== undefined) continue
      const contributions = this.contributions.get(registration.definition.id)
      if (contributions?.size !== 1) continue
      const [contributed] = contributions
      if (contributed !== undefined) candidates.push({ definition: registration.definition, contributed, effective: {} })
    }
    if (candidates.length === 0) return new Map()
    for (const runtime of shortcutRuntimes) {
      for (const platform of shortcutPlatforms) {
        const profile: ShortcutProfile = `${runtime}:${platform}`
        const originals: { definition: ShortcutDefinition; normalized: NormalizedBinding }[] = []
        for (const { definition } of this.commands.values()) {
          const binding = resolveShortcutDefault(definition, runtime, platform)
          if (binding !== undefined) originals.push({ definition, normalized: normalizeBinding(binding, platform) })
        }
        const fixed = [...this.fixedCommands.values()].flatMap(command =>
          command.bindings.map(binding => normalizeBinding(binding, platform)))
        const proposals: ContributionProposal[] = []
        for (const candidate of candidates) {
          const binding = candidate.contributed[profile]
          if (binding === undefined) continue
          const normalized = normalizeBinding(binding, platform)
          if (bindingIssue(normalized, runtime, platform, candidate.definition) !== null) continue
          if (fixed.some(other => overlappingBindings(other, normalized))) continue
          if (originals.some(({ definition, normalized: original }) => definition.id !== candidate.definition.id
            && bindingsConflict(normalized, original, candidate.definition, definition))) continue
          proposals.push({ candidate, binding, normalized })
        }
        const accepted = new Map<ShortcutCommandId, ShortcutBinding>()
        for (const proposal of proposals) {
          const conflict = proposals.some(other => other.candidate.definition.id !== proposal.candidate.definition.id
            && bindingsConflict(proposal.normalized, other.normalized, proposal.candidate.definition, other.candidate.definition))
          if (!conflict) accepted.set(proposal.candidate.definition.id, proposal.binding)
        }
        for (const candidate of candidates) {
          const contributed = accepted.get(candidate.definition.id)
          const binding = contributed ?? candidate.definition.defaults[profile]
          if (binding !== undefined) {
            candidate.effective[profile] = contributed === undefined ? binding : copyBinding(contributed)
          }
        }
      }
    }
    return new Map(candidates.map(candidate => [candidate.definition.id, candidate.effective]))
  }

  /**
   * Register a read-only input action whose keys cannot be assigned to editable commands.
   * @param command - owner-localized action and readable sequence.
   * @returns idempotent disposer removing its reference row.
   */
  registerFixed(command: ShortcutFixedCommand): () => void {
    if (this.fixedCommands.has(command.id) || this.commands.has(command.id)) throw new Error(`Duplicate shortcut command: ${command.id}`)
    for (const binding of command.bindings) normalizeBinding(binding, this.platform)
    this.fixedCommands.set(command.id, command)
    this.refreshLabels()
    return () => {
      if (this.fixedCommands.get(command.id) !== command) return
      this.fixedCommands.delete(command.id)
      this.refreshLabels()
    }
  }

  private refreshFixedLabels(): void {
    this.fixedCatalog.set([...this.fixedCommands.values()].map(command => ({
      id: command.id, label: command.label(), keys: command.keys, group: command.group,
      bindings: command.bindings.map(binding => normalizeBinding(binding, this.platform)),
    })))
  }

  /**
   * Publish accepted preferences and all derived labels atomically.
   * @param config - storage owner's latest accepted snapshot.
   */
  configure(config: ShortcutConfigSnapshot): void {
    const current = this.config.getSnapshot()
    if (config.revision === current.revision && config.status === current.status && config.error === current.error) return
    this.refreshLabels(config)
  }

  /**
   * Register atomically after checking defaults for all supported platforms and shells.
   * @param command - feature-owned command definition.
   * @returns idempotent disposer removing both matching and catalog entries.
   */
  register(command: ShortcutCommand): () => void {
    return this.add(command)
  }

  /**
   * Register an explicitly scoped local action. Ordinary registration ignores plugin-specific fields.
   * @param command - focus owner and action to register.
   * @returns idempotent disposer for this registration only.
   */
  registerScoped(command: ScopedShortcutCommand): () => void {
    return this.add(command, { scope: command.scope, scopeLabel: command.scopeLabel })
  }

  private add(command: ShortcutCommand, scoped?: FocusOwner): () => void {
    if (this.commands.has(command.id) || this.fixedCommands.has(command.id)) throw new Error(`Duplicate shortcut command: ${command.id}`)
    const { id, defaults, dispatch, unmodified } = command
    if (scoped !== undefined && (dispatch !== 'local' || unmodified !== undefined || !isShortcutScope(scoped.scope)
      || typeof scoped.scopeLabel !== 'function')) throw new Error(`Invalid scoped shortcut: ${id}`)
    const definition: ShortcutDefinition = { id, defaults,
      ...(dispatch === undefined ? {} : { dispatch }),
      ...(unmodified === undefined ? {} : { unmodified }),
      ...(scoped === undefined ? {} : { scope: scoped.scope }) }
    for (const runtime of shortcutRuntimes) {
      for (const platform of shortcutPlatforms) {
        const candidate = resolveShortcutDefault(definition, runtime, platform)
        if (candidate === undefined) continue
        const binding = normalizeBinding(candidate, platform)
        const issue = bindingIssue(binding, runtime, platform, definition)
        if (runtime === 'web' && !isWebBindingAllowed(binding, platform) && issue !== null) {
          throw new Error(`Unsupported Web shortcut: ${command.id}`)
        }
        if (issue !== null) throw new Error(`Reserved shortcut default: ${command.id}`)
        for (const { definition: existing } of this.commands.values()) {
          const other = resolveShortcutDefault(existing, runtime, platform)
          if (other !== undefined && bindingsConflict(binding, normalizeBinding(other, platform), definition, existing)) {
            throw new Error(`Conflicting shortcut defaults: ${command.id} and ${existing.id} (${runtime}:${platform})`)
          }
        }
      }
    }
    const registration = { command, definition, ...(scoped === undefined ? {} : { scoped }) }
    this.commands.set(id, registration)
    this.refreshLabels()
    return () => {
      if (this.commands.get(id) !== registration) return
      this.commands.delete(id)
      this.refreshLabels()
    }
  }

  /**
   * Recompute effective bindings when preferences, commands, or locale change.
   * @param config - accepted configuration, defaulting to the current snapshot.
   */
  refreshLabels(config: ShortcutConfigSnapshot = this.config.getSnapshot()): void {
    this.bindings.clear()
    this.scopedBindings.clear()
    this.conflicts.clear()
    const rows = effectiveShortcuts(this.definitions(), config.document, this.runtime, this.platform)
    const catalog = rows.map((row) => {
      const registration = this.commands.get(row.id)
      if (registration === undefined) throw new Error(`Unknown shortcut: ${row.id}`)
      const { command, scoped } = registration
      const enabled = config.status !== 'loading' && row.issue === null && row.conflicts.length === 0
      if (row.binding !== null && config.status !== 'loading' && row.issue === null) {
        const key = bindingKey(row.binding)
        if (scoped === undefined) {
          (enabled ? this.bindings : this.conflicts).set(key, command)
        } else if (enabled) {
          const owners = this.scopedBindings.get(key) ?? new Map<string, ShortcutCommand>()
          owners.set(scoped.scope, command)
          this.scopedBindings.set(key, owners)
        }
      }
      const presented = presentBinding(row.binding, this.platform)
      const fallback = scoped === undefined && row.binding === null && !row.modified
        && config.status === 'ready' && row.issue === null && row.conflicts.length === 0
        ? command.fallbackKeys : undefined
      return { ...row, label: command.label(), aliases: command.aliases,
        ...(scoped === undefined ? {} : { scope: scoped.scope, scopeLabel: scoped.scopeLabel.call(command) }),
        ...(command.dispatch === undefined ? {} : { dispatch: command.dispatch }),
        ...(command.unmodified === undefined ? {} : { unmodified: command.unmodified }),
        keys: fallback ?? presented.keys,
        aria: enabled ? presented.aria : undefined }
    })
    this.state.set({ config, catalog })
    this.refreshFixedLabels()
  }

  /**
   * Invoke a native menu selection independently of its optional key binding.
   * @param id - registered product command.
   * @param context - live input owner and modal state.
   */
  invoke(id: ShortcutCommandId, context: ShortcutContext): void {
    const registration = this.commands.get(id)
    if (registration === undefined || registration.scoped !== undefined) return
    const { command } = registration
    if (context.modal !== null && !command.modals.includes(context.modal)) return
    const result = command.resolve({ ...context, source: 'menu' })
    if (result.status === 'handled') result.run()
  }

  private resolveCommand(command: ShortcutCommand, context: ShortcutContext, gesture: ShortcutGesture,
    consume: () => void): ShortcutDispatch {
    const resolution = command.resolve(context)
    if (resolution.status === 'pass') return resolution
    consume()
    if (resolution.status === 'blocked') return { ...resolution, commandId: command.id }
    if (!gesture.repeat || command.allowRepeat === true) resolution.run()
    return { status: 'handled', commandId: command.id }
  }

  private dispatchScoped(owners: ReadonlyMap<string, ShortcutCommand>, gesture: ShortcutGesture,
    context: ShortcutContext, consume: () => void): ShortcutDispatch {
    const { target, region, modal, source } = context
    if (modal !== null || region === 'terminal' || (source !== undefined && source !== 'keyboard')
      || !target?.isConnected || target.ownerDocument.activeElement !== target
      || target.closest('.xterm, iframe, webview, [inert]')) return { status: 'pass' }
    // A scope may appear more than once, but its resolver only runs for the nearest owner.
    const seen = new Set<string>()
    for (let element: Element | null = target; element !== null; element = element.parentElement) {
      const name = element.getAttribute('data-shortcut-scope')
      if (name === null || seen.has(name)) continue
      seen.add(name)
      const command = owners.get(name)
      if (!command?.regions.includes(region)) continue
      const result = this.resolveCommand(command, context, gesture, consume)
      if (result.status !== 'pass') return result
    }
    return { status: 'pass' }
  }

  /**
   * Windows/macOS Desktop bindings override local regions and modal controls independently of their configuration source.
   * @param gesture - normalized DOM/native input facts.
   * @param context - synchronous input and modal owner.
   * @param consume - adapter's preventDefault, called before business execution.
   * @param scope - restrict matching to local or native commands; all commands match by default.
   * @returns handled, blocked with a reason, or pass for local/system input.
   */
  dispatch(gesture: ShortcutGesture & { localChecked?: boolean }, context: ShortcutContext, consume: () => void,
    scope: 'all' | 'local' | 'native' = 'all'): ShortcutDispatch {
    if (gesture.defaultPrevented || gesture.composing) return { status: 'pass' }
    const modifiers = (['control', 'alt', 'shift', 'meta'] as const).filter(value => gesture[value])
    const pairKey = bindingKey({ code: gesture.code, modifiers,
      ...(gesture.secondCode === undefined ? {} : { secondCode: gesture.secondCode }) })
    const key = this.bindings.has(pairKey) || this.conflicts.has(pairKey) ? pairKey : bindingKey({ code: gesture.code, modifiers })
    const owners = this.scopedBindings.get(key)
    if (owners && scope !== 'native' && !gesture.localChecked && gesture.secondCode === undefined) {
      const result = this.dispatchScoped(owners, gesture, context, consume)
      if (result.status !== 'pass') return result
    }
    const command = this.bindings.get(key) ?? this.conflicts.get(key)
    if (command === undefined) return { status: 'pass' }
    const local = command.dispatch === 'local'
    if ((scope === 'local' && !local) || ((scope === 'native' || gesture.localChecked) && local)) return { status: 'pass' }
    const priority = !local && this.runtime === 'desktop' && (this.platform === 'windows' || this.platform === 'macos')
    if (!priority && !command.regions.includes(context.region)) return { status: 'pass' }
    // A local binding must never steal typing, Shift selection or input in a modal editor.
    if (local && context.region === 'editable' && (context.modal !== null || !this.bindings.has(key)
      || (!gesture.control && !gesture.alt && !gesture.meta))) return { status: 'pass' }
    if (command.unmodified === 'page-only' && !gesture.control && !gesture.alt && !gesture.shift && !gesture.meta
      && context.region !== 'page') return { status: 'pass' }
    if (!priority && context.region === 'terminal' && gesture.control && !gesture.meta && !gesture.alt && !gesture.shift
      && (gesture.code === 'KeyW' || gesture.code === 'KeyR')) return { status: 'pass' }
    if (!this.bindings.has(key)) {
      consume()
      return { status: 'blocked', commandId: command.id, reason: 'conflict' }
    }
    if (!priority && context.modal !== null && !command.modals.includes(context.modal)) {
      consume()
      return { status: 'blocked', commandId: command.id, reason: 'modal' }
    }
    return this.resolveCommand(command, context, gesture, consume)
  }
}
