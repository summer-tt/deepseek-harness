/** Pure geometry helpers for Desktop window usability, recovery and placement. */
import type { Rectangle } from 'electron'

/** Minimal monitor shape used by geometry calculations. */
export interface MonitorArea {
  id: number
  workArea: Rectangle
}

/** Persisted geometry triple that always comes from one source record. */
export interface GeometryTriple {
  bounds: Rectangle
  display: number
  area: Rectangle
}

/** Persisted fields needed to judge a window geometry. */
export type GeometryLike = GeometryTriple & { id: string }

/** One window that needs a fresh position on a target work area. */
export interface PlacementItem {
  id: string
  width: number
  height: number
  area: Rectangle
  anchor: Rectangle
}

/** Inputs for resolving a group of persisted window geometries together. */
export interface ResolveOptions {
  backupPool: readonly GeometryLike[]
  lastGood: ReadonlyMap<string, GeometryTriple>
  occupied: readonly Rectangle[]
}

const STRIP_HEIGHT = 32
const MIN_VISIBLE_WIDTH = 64
const MIN_VISIBLE_HEIGHT = 16
const OFFSET_STEP = 32

/**
 * Copy a rectangle so stored records never alias mutable native bounds.
 * @param rect - Source rectangle.
 * @returns Independent rectangle copy.
 */
export function copyRect(rect: Rectangle): Rectangle {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

/**
 * Compare two rectangles by value.
 * @param a - First rectangle.
 * @param b - Second rectangle.
 * @returns Whether all four fields match.
 */
export function sameRect(a: Rectangle, b: Rectangle): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/**
 * Map logical pixels only when the work area changes, keeping the window inside the target.
 * @param bounds - Original window bounds in device-independent pixels.
 * @param area - Original work area.
 * @param next - Target work area.
 * @returns Bounds scaled and clamped to the target work area.
 */
export function mapRect(bounds: Rectangle, area: Rectangle, next: Rectangle): Rectangle {
  const ratioX = next.width / area.width
  const ratioY = next.height / area.height
  const width = Math.min(next.width, Math.max(520, Math.round(bounds.width * ratioX)))
  const height = Math.min(next.height, Math.max(600, Math.round(bounds.height * ratioY)))
  const x = Math.max(0, Math.min(next.width - width, Math.round((bounds.x - area.x) * ratioX)))
  const y = Math.max(0, Math.min(next.height - height, Math.round((bounds.y - area.y) * ratioY)))
  return { x: next.x + x, y: next.y + y, width, height }
}

/**
 * Check whether one display exposes an operable top strip of the window.
 * @param bounds - Window bounds in absolute DIP coordinates.
 * @param area - One display's work area in absolute DIP coordinates.
 * @returns True when at least 64x16 DIP (capped by window and work area size) of the top strip is visible.
 */
export function usableOnArea(bounds: Rectangle, area: Rectangle): boolean {
  if (bounds.width <= 0 || bounds.height <= 0 || area.width <= 0 || area.height <= 0) return false
  const stripHeight = Math.min(STRIP_HEIGHT, bounds.height)
  const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
  const overlapY = Math.min(bounds.y + stripHeight, area.y + area.height) - Math.max(bounds.y, area.y)
  const needWidth = Math.min(MIN_VISIBLE_WIDTH, bounds.width, area.width)
  const needHeight = Math.min(MIN_VISIBLE_HEIGHT, stripHeight, area.height)
  return overlapX >= needWidth && overlapY >= needHeight
}

/**
 * Check usability on any single candidate work area.
 * @param bounds - Window bounds in absolute DIP coordinates.
 * @param areas - Candidate work areas in absolute DIP coordinates.
 * @returns True when one work area exposes an operable top strip.
 */
export function usableOnAny(bounds: Rectangle, areas: readonly Rectangle[]): boolean {
  return areas.some(area => usableOnArea(bounds, area))
}

/**
 * Judge a saved record relative to its recorded work area. Adjacent online screens are also allowed
 * when the recorded display and its work area are unchanged.
 * @param entry - Geometry and original work area.
 * @param online - Currently attached displays.
 * @returns Whether the position exposes an operable title-bar strip.
 */
export function usableAtLoad(entry: GeometryTriple, online: readonly MonitorArea[]): boolean {
  if (usableOnArea(entry.bounds, entry.area)) return true
  const attached = online.find(item => item.id === entry.display)
  if (!attached || !sameRect(attached.workArea, entry.area)) return false
  return usableOnAny(entry.bounds, online.map(item => item.workArea))
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function overlapArea(a: Rectangle, b: Rectangle): number {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return width * height
}

function containsRect(outer: Rectangle, inner: Rectangle): boolean {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height
}

function findCornerPinnedIds(
  entries: readonly GeometryLike[],
  backupPool: readonly GeometryLike[],
  online: readonly MonitorArea[],
): Set<string> {
  const backupById = new Map<string, GeometryLike>()
  for (const item of backupPool) {
    if (!backupById.has(item.id)) backupById.set(item.id, item)
  }
  const groups = new Map<string, string[]>()
  for (const item of entries) {
    const saved = backupById.get(item.id)
    if (!saved) continue
    if (saved.display !== item.display || !sameRect(saved.area, item.area)) continue
    if (saved.bounds.width !== item.bounds.width || saved.bounds.height !== item.bounds.height) continue
    if (usableAtLoad(saved, online)) continue
    if (!sameRect(mapRect(saved.bounds, saved.area, item.area), item.bounds)) continue
    const pinnedX = item.bounds.x + item.bounds.width === item.area.x + item.area.width
    const pinnedY = item.bounds.y + item.bounds.height === item.area.y + item.area.height
    if (!pinnedX || !pinnedY) continue
    const key = `${item.display}:${item.area.x + item.area.width}:${item.area.y + item.area.height}`
    const list = groups.get(key) ?? []
    list.push(item.id)
    groups.set(key, list)
  }
  const result = new Set<string>()
  for (const list of groups.values()) {
    if (list.length < 2) continue
    for (const id of list) result.add(id)
  }
  return result
}

function candidatesFor(item: PlacementItem, width: number, height: number, occupied: readonly Rectangle[]): Rectangle[] {
  const area = item.area
  const minX = area.x
  const minY = area.y
  const maxX = area.x + Math.max(0, area.width - width)
  const maxY = area.y + Math.max(0, area.height - height)
  const points: Array<{ x: number; y: number }> = [
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: minX, y: maxY },
    { x: maxX, y: maxY },
    { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2) },
  ]
  for (const rect of occupied) {
    points.push(
      { x: rect.x - width, y: rect.y },
      { x: rect.x + rect.width, y: rect.y },
      { x: rect.x, y: rect.y - height },
      { x: rect.x, y: rect.y + rect.height },
    )
  }
  const anchorX = clamp(item.anchor.x, minX, maxX)
  const anchorY = clamp(item.anchor.y, minY, maxY)
  for (const step of [1, 2]) {
    const delta = step * OFFSET_STEP
    points.push(
      { x: anchorX + delta, y: anchorY + delta },
      { x: anchorX - delta, y: anchorY + delta },
      { x: anchorX + delta, y: anchorY - delta },
      { x: anchorX - delta, y: anchorY - delta },
    )
  }
  const seen = new Set<string>()
  const result: Rectangle[] = []
  for (const point of points) {
    const x = clamp(point.x, minX, maxX)
    const y = clamp(point.y, minY, maxY)
    const key = `${x}:${y}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ x, y, width, height })
  }
  return result
}

function overlapSum(rect: Rectangle, occupied: readonly Rectangle[]): number {
  let total = 0
  for (const other of occupied) total += overlapArea(rect, other)
  return total
}

/**
 * Deterministically assign positions to windows that lack usable geometry, largest first.
 * @param requests - Windows needing placement with preferred size, target work area and anchor.
 * @param occupied - Fixed rectangles that already occupy space and are never moved.
 * @returns Chosen bounds per requested ID.
 */
export function allocatePositions(requests: readonly PlacementItem[], occupied: readonly Rectangle[]): Map<string, Rectangle> {
  const order = [...requests]
  order.sort((a, b) => {
    const areaDiff = b.width * b.height - a.width * a.height
    if (areaDiff !== 0) return areaDiff
    return compareIds(a.id, b.id)
  })
  const taken = occupied.map(copyRect)
  const chosen = new Map<string, Rectangle>()
  for (const item of order) {
    const area = item.area
    const width = Math.max(1, Math.min(area.width, Math.round(item.width)))
    const height = Math.max(1, Math.min(area.height, Math.round(item.height)))
    const candidates = candidatesFor(item, width, height, taken)
    let best = candidates[0] ?? { x: area.x, y: area.y, width, height }
    let bestRank = usableOnArea(best, area) ? 0 : 1
    let bestOverlap = overlapSum(best, taken)
    for (const candidate of candidates.slice(1)) {
      const rank = usableOnArea(candidate, area) ? 0 : 1
      const overlap = overlapSum(candidate, taken)
      let prefer = false
      if (rank !== bestRank) prefer = rank < bestRank
      else if (overlap !== bestOverlap) prefer = overlap < bestOverlap
      else if (candidate.y !== best.y) prefer = candidate.y < best.y
      else prefer = candidate.x < best.x
      if (prefer) {
        best = candidate
        bestRank = rank
        bestOverlap = overlap
      }
    }
    const rect = copyRect(best)
    taken.push(rect)
    chosen.set(item.id, rect)
  }
  return chosen
}

function tripleOnTarget(bounds: Rectangle, target: MonitorArea): GeometryTriple {
  return { bounds: copyRect(bounds), display: target.id, area: copyRect(target.workArea) }
}

function borrowedTriple(source: GeometryTriple, online: readonly MonitorArea[], primary: MonitorArea): GeometryTriple {
  const attached = online.find(item => item.id === source.display)
  if (attached && sameRect(attached.workArea, source.area) && usableAtLoad(source, online)) {
    return tripleOnTarget(source.bounds, attached)
  }
  const target = attached ?? primary
  return tripleOnTarget(mapRect(source.bounds, source.area, target.workArea), target)
}

function findBackupGood(id: string, pool: readonly GeometryLike[], online: readonly MonitorArea[]): GeometryLike | undefined {
  for (let index = pool.length - 1; index >= 0; index--) {
    const item = pool[index]
    if (item && item.id === id && usableAtLoad(item, online)) return item
  }
  return undefined
}

/**
 * Resolve one batch of persisted records: keep usable positions, remap changed or removed displays,
 * borrow same-ID runtime then backup geometry for anomalous ones, and allocate only where nothing usable exists.
 * @param entries - Records to resolve; output preserves their order.
 * @param online - Currently attached displays.
 * @param primary - Primary or fallback online display.
 * @param options - Load-time backup pool, live last-good cache and external occupancy.
 * @returns Resolved triples aligned with `entries`.
 */
export function resolveGeometryGroup(
  entries: readonly GeometryLike[],
  online: readonly MonitorArea[],
  primary: MonitorArea,
  options: ResolveOptions,
): GeometryTriple[] {
  const pinned = findCornerPinnedIds(entries, options.backupPool, online)
  const results: Array<GeometryTriple | undefined> = new Array<GeometryTriple | undefined>(entries.length)
  const occupied = options.occupied.map(copyRect)
  const placed: Array<{ bounds: Rectangle; sourceDisplay: number }> = []
  const onlineChanged: number[] = []
  const removedDisplay: number[] = []
  const needsAllocation = new Set<number>()

  // Pass 1: unchanged work area and usable position -> exact rectangle, claimed before any remap.
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry || pinned.has(entry.id) || !usableAtLoad(entry, online)) continue
    const attached = online.find(item => item.id === entry.display)
    if (attached && sameRect(attached.workArea, entry.area)) {
      const triple = tripleOnTarget(entry.bounds, attached)
      results[index] = triple
      occupied.push(copyRect(triple.bounds))
      placed.push({ bounds: copyRect(triple.bounds), sourceDisplay: entry.display })
    } else if (attached) {
      onlineChanged.push(index)
    } else {
      removedDisplay.push(index)
    }
  }

  // Pass 2: remap online-display workArea changes first, then removed displays, ordered by persistent ID.
  const remapOrder = [...onlineChanged, ...removedDisplay].sort((a, b) => {
    const aOnline = onlineChanged.includes(a) ? 0 : 1
    const bOnline = onlineChanged.includes(b) ? 0 : 1
    if (aOnline !== bOnline) return aOnline - bOnline
    const left = entries[a]
    const right = entries[b]
    if (!left || !right) return a - b
    const byId = compareIds(left.id, right.id)
    return byId !== 0 ? byId : a - b
  })
  for (const index of remapOrder) {
    const entry = entries[index]
    if (!entry) continue
    const target = online.find(item => item.id === entry.display) ?? primary
    const triple = tripleOnTarget(mapRect(entry.bounds, entry.area, target.workArea), target)
    const isRemoved = !online.some(item => item.id === entry.display)
    const foreignCollision = isRemoved && placed.some(other =>
      other.sourceDisplay !== entry.display
      && (sameRect(other.bounds, triple.bounds) || containsRect(other.bounds, triple.bounds) || containsRect(triple.bounds, other.bounds)))
    if (foreignCollision) {
      needsAllocation.add(index)
    } else {
      results[index] = triple
      occupied.push(copyRect(triple.bounds))
      placed.push({ bounds: copyRect(triple.bounds), sourceDisplay: entry.display })
    }
  }

  // Pass 3: anomalous or pinned entries prefer runtime last-good, then same-ID backup, then allocation.
  for (let index = 0; index < entries.length; index++) {
    if (results[index] || needsAllocation.has(index)) continue
    const entry = entries[index]
    if (!entry) continue
    const good = options.lastGood.get(entry.id)
    if (good) {
      const triple = borrowedTriple(good, online, primary)
      results[index] = triple
      occupied.push(copyRect(triple.bounds))
      continue
    }
    const backupHit = findBackupGood(entry.id, options.backupPool, online)
    if (backupHit) {
      const triple = borrowedTriple(backupHit, online, primary)
      results[index] = triple
      occupied.push(copyRect(triple.bounds))
      continue
    }
    needsAllocation.add(index)
  }

  if (needsAllocation.size > 0) {
    const targets = new Map<number, MonitorArea>()
    const requests: PlacementItem[] = []
    for (const index of needsAllocation) {
      const entry = entries[index]
      if (!entry) continue
      const target = online.find(item => item.id === entry.display) ?? primary
      targets.set(index, target)
      const scaled = mapRect(entry.bounds, entry.area, target.workArea)
      requests.push({ id: entry.id, width: scaled.width, height: scaled.height, area: copyRect(target.workArea), anchor: scaled })
    }
    const allocated = allocatePositions(requests, occupied)
    for (const index of needsAllocation) {
      const target = targets.get(index)
      const entry = entries[index]
      if (!target || !entry) continue
      const fallback = mapRect(entry.bounds, entry.area, target.workArea)
      results[index] = tripleOnTarget(allocated.get(entry.id) ?? fallback, target)
    }
  }

  return entries.map((entry, index) => results[index] ?? {
    bounds: copyRect(entry.bounds),
    display: entry.display,
    area: copyRect(entry.area),
  })
}
