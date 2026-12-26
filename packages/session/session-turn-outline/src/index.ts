/**
 * The `turnOutline` projection anchors navigation at turn boundaries.
 * `userInputPositions` identifies each human message for exact history reads.
 *
 * @module @deepseek-ai/dsh-session-turn-outline
 */

import type { Context } from '@deepseek-ai/cordis'
import { turnOutlineProjectionDefinition, userInputPositionsProjectionDefinition } from './projection.ts'

export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'session-turn-outline'
/** The projection registry is the plugin's whole purpose; without it the fiber stays pending. */
export const inject = ['sessionProjections']

/**
 * Register both projections on the plugin's fiber so unloading removes both keys.
 * @param ctx - registrant context carrying the projection registry.
 * @returns when the plugin is ready.
 */
export async function apply(ctx: Context): Promise<void> {
  await Promise.all([
    ctx.sessionProjections.register(turnOutlineProjectionDefinition),
    ctx.sessionProjections.register(userInputPositionsProjectionDefinition),
  ])
}
