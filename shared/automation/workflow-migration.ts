import type { AutomationSettings } from './contracts.js';
import type { WorkflowGraph } from './workflow-graph.js';
import { migrateLegacySettings } from './migrations/legacy-routes.js';

export type { WorkflowPresetDescriptor } from './migrations/preset-helpers.js';
export { WORKFLOW_PRESETS } from './migrations/presets.js';

export class WorkflowMigration {
  /**
   * Deterministically converts legacy pipeline[] + pipelineRoutes[] settings into a valid WorkflowGraph.
   * Preserves check barriers, explicit passTo/retry routes, PlanReviewer loop and Local squash merge.
   */
  public static fromSettings(settings: AutomationSettings): WorkflowGraph {
    return migrateLegacySettings(settings);
  }
}
