export type PyramidBlockStatus = 'planned' | 'in_progress' | 'done';

export type PyramidBlockComputedStatus = 'locked' | 'ready' | 'in_progress' | 'done';

export interface PyramidBlockerRef {
  readonly id: string;
  readonly title: string;
  readonly layerTitle: string;
}

export interface PyramidLinkedTask {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly type: string;
  readonly exists: boolean;
}

export interface PyramidBlock {
  readonly id: string;
  readonly layerId: string;
  readonly title: string;
  readonly description: string;
  readonly position: number;
  readonly manualStatus: PyramidBlockStatus;
  readonly tags: readonly string[];
  readonly dependsOn: readonly string[];
  readonly taskIds: readonly string[];
  readonly computedStatus: PyramidBlockComputedStatus;
  readonly blockedBy: readonly PyramidBlockerRef[];
  readonly linkedTasks: readonly PyramidLinkedTask[];
  readonly progress: { readonly done: number; readonly total: number };
}

export interface PyramidLayer {
  readonly id: string;
  readonly level: number;
  readonly title: string;
  readonly subtitle: string;
  readonly color: string;
  readonly blocks: readonly PyramidBlock[];
  readonly progress: { readonly done: number; readonly total: number };
}

export interface PyramidStats {
  readonly totalBlocks: number;
  readonly doneBlocks: number;
  readonly inProgressBlocks: number;
  readonly readyBlocks: number;
  readonly lockedBlocks: number;
}

export interface PyramidRoadmap {
  readonly workspace: string;
  readonly title: string;
  readonly vision: string;
  readonly layers: readonly PyramidLayer[];
  readonly stats: PyramidStats;
}

export interface CreatePyramidLayerInput {
  readonly title: string;
  readonly subtitle?: string;
  readonly color?: string;
  readonly level?: number;
}

export interface UpdatePyramidLayerInput {
  readonly title?: string;
  readonly subtitle?: string;
  readonly color?: string;
  readonly level?: number;
}

export interface CreatePyramidBlockInput {
  readonly layerId: string;
  readonly title: string;
  readonly description?: string;
  readonly manualStatus?: PyramidBlockStatus;
  readonly tags?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly taskIds?: readonly string[];
}

export interface UpdatePyramidBlockInput {
  readonly layerId?: string;
  readonly title?: string;
  readonly description?: string;
  readonly manualStatus?: PyramidBlockStatus;
  readonly tags?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly taskIds?: readonly string[];
}

export interface UpdatePyramidMetaInput {
  readonly title?: string;
  readonly vision?: string;
}
