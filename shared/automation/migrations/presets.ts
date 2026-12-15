import type { WorkflowPresetDescriptor } from './preset-helpers.js';
import { branchAcceptancePreset, clarifyTaskPreset, quickFixPreset } from './presets-basic.js';
import { fullFeaturePreset, migrationApiPlanPreset, saboteurAdversarialPreset } from './presets-feature.js';
import { regressionBeforeAfterPreset, regressionDiagnosisPreset, selfImprovementPreset } from './presets-maintenance.js';
import { marketResearchPreset } from './presets-market-research.js';
import { planReviewPanelPreset } from './presets-plan-panel.js';
import { requirementsToPlanPreset } from './presets-plan-gate.js';
import { complexityRoutePreset } from './presets-routing.js';
import { routerBranchPreset } from './presets-router-branch.js';
import { smartUiSplitPreset, uiVisualTaskPreset } from './presets-ui.js';

export const WORKFLOW_PRESETS: readonly WorkflowPresetDescriptor[] = [
  clarifyTaskPreset,
  regressionDiagnosisPreset,
  regressionBeforeAfterPreset,
  branchAcceptancePreset,
  quickFixPreset,
  fullFeaturePreset,
  uiVisualTaskPreset,
  selfImprovementPreset,
  smartUiSplitPreset,
  migrationApiPlanPreset,
  saboteurAdversarialPreset,
  complexityRoutePreset,
  routerBranchPreset,
  requirementsToPlanPreset,
  planReviewPanelPreset,
  marketResearchPreset,
];
