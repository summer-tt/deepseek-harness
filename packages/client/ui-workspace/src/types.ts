/** Workspace navigation configuration shared by the Host and Client faces; types only. */
import type { Volatile } from '@deepseek-ai/cordis'

/** Live Workspace navigation preferences; the browser receives every field through its synced Config. */
export interface WorkspaceNavigationConfig {
  /** Recently viewed Sessions needing no attention kept loaded besides the main-view Session. */
  recentViewLimit: Volatile<number>
  /** Live history budget for recent Sessions on each paired Host across same-origin windows. */
  remoteLiveViewLimit: Volatile<number>
  /**
   * Return to the previous accessible conversation after archiving the current Session.
   * Defaults to false on the Host; an absent value from an older Host keeps automatic return enabled.
   */
  resumeAfterArchive?: Volatile<boolean>
}
