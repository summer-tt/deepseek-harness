interface RetirementRequest {
  readonly scope: string
  readonly revision: number
}

interface RetiredViews {
  readonly scope: string
  epoch: number | undefined
  readonly outstanding: Set<object>
  readonly acknowledge: () => void
}

/** Tracks committed history surfaces in one renderer document. */
export class HistoryViewRetirement {
  private readonly mounted = new Map<string, Set<object>>()
  private readonly pending = new Map<number, RetiredViews>()
  private latestRevision = 0
  private closed = false

  /**
   * Register a view during commit.
   * @param scope - Session identity within this binding.
   * @returns Hooks for confirming a cleared view or DOM removal, unless the binding closed.
   */
  mount(scope: string): { cleared(epoch: number): void; unmount(removed?: boolean): void } | undefined {
    const view = {}
    if (this.closed) return undefined
    let views = this.mounted.get(scope)
    if (views === undefined) {
      views = new Set()
      this.mounted.set(scope, views)
    }
    views.add(view)
    return {
      cleared: (epoch: number) => {
        for (const [revision, retirement] of [...this.pending]) {
          if (retirement.epoch === epoch && retirement.outstanding.delete(view)) this.finish(revision, retirement)
        }
      },
      unmount: (removed = true) => {
        if (!views.delete(view)) return
        if (views.size === 0) this.mounted.delete(scope)
        if (!removed) return
        for (const [revision, retirement] of [...this.pending]) {
          if (retirement.outstanding.delete(view)) this.finish(revision, retirement)
        }
      },
    }
  }

  /**
   * Capture committed views before applying an invalidation.
   * @param request - Session scope and increasing revision supplied by Main.
   * @param acknowledge - Confirm once every captured view has cleared or left the document.
   * @returns Whether the revision is pending and can accept an epoch.
   */
  begin(request: RetirementRequest, acknowledge: () => void): boolean {
    if (this.closed || !Number.isSafeInteger(request.revision) || request.revision <= this.latestRevision) return false
    this.latestRevision = request.revision
    const views = this.mounted.get(request.scope)
    if (views === undefined || this.pending.size >= 16) return false
    this.pending.set(request.revision, { scope: request.scope, epoch: undefined, outstanding: new Set(views), acknowledge })
    return true
  }

  /**
   * Bind the epoch before React commits the invalidation.
   * @param request - Previously accepted retirement request.
   * @param epoch - Generation returned by the synchronous Session invalidation.
   * @returns Whether this request accepted the epoch.
   */
  bindEpoch(request: RetirementRequest, epoch: number): boolean {
    const retirement = this.pending.get(request.revision)
    if (retirement === undefined || retirement.scope !== request.scope || retirement.epoch !== undefined
      || !Number.isSafeInteger(epoch) || epoch < 0) return false
    retirement.epoch = epoch
    this.finish(request.revision, retirement)
    return true
  }

  /**
   * Stop waiting when Main withdraws a request.
   * @param revision - Superseded revision.
   */
  cancel(revision: number): void {
    this.pending.delete(revision)
  }

  /** Release all mounted views and pending callbacks without acknowledging them. */
  close(): void {
    this.closed = true
    this.mounted.clear()
    this.pending.clear()
  }

  private finish(revision: number, retirement: RetiredViews): void {
    if (retirement.epoch === undefined || retirement.outstanding.size !== 0 || this.pending.get(revision) !== retirement) return
    this.pending.delete(revision)
    retirement.acknowledge()
  }
}
