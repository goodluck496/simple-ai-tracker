import crypto from 'node:crypto';
import type { SqlDatabase } from '../db/sql-database.js';
import { TrackerError } from '../core/errors.js';
import type {
  CreatePyramidBlockInput,
  CreatePyramidLayerInput,
  PyramidBlock,
  PyramidBlockComputedStatus,
  PyramidBlockStatus,
  PyramidBlockerRef,
  PyramidLayer,
  PyramidLinkedTask,
  PyramidRoadmap,
  ReplacePyramidBlockInput,
  ReplacePyramidInput,
  UpdatePyramidBlockInput,
  UpdatePyramidLayerInput,
  UpdatePyramidMetaInput,
} from '../../../shared/roadmap-pyramid.js';

interface MetaRow {
  title: string;
  vision: string;
  seeded: number;
}

interface LayerRow {
  id: string;
  level: number;
  title: string;
  subtitle: string;
  color: string;
}

interface BlockRow {
  id: string;
  layer_id: string;
  title: string;
  description: string;
  position: number;
  manual_status: string;
  tags_json: string;
  depends_on_json: string;
  task_ids_json: string;
}

interface TaskLookupRow {
  id: string;
  title: string;
  status: string;
  type: string;
}

const ACTIVE_TASK_STATUSES = new Set(['in_progress', 'questions', 'testing', 'review', 'planning', 'ready']);
const VALID_MANUAL_STATUSES = new Set<PyramidBlockStatus>(['planned', 'in_progress', 'done']);
const DEFAULT_LAYER_COLORS = [
  '#0284c7',
  '#0ea5e9',
  '#2563eb',
  '#4f46e5',
  '#6366f1',
  '#7c3aed',
  '#9333ea',
  '#c026d3',
  '#db2777',
  '#10b981',
] as const;

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function normalizeManualStatus(value: string): PyramidBlockStatus {
  return VALID_MANUAL_STATUSES.has(value as PyramidBlockStatus) ? (value as PyramidBlockStatus) : 'planned';
}

function hasDependencyCycle(graph: ReadonlyMap<string, readonly string[]>): boolean {
  const state = new Map<string, 0 | 1 | 2>();
  const dfs = (node: string): boolean => {
    const current = state.get(node) ?? 0;
    if (current === 1) return true;
    if (current === 2) return false;
    state.set(node, 1);
    for (const dep of graph.get(node) ?? []) {
      if (graph.has(dep) && dfs(dep)) return true;
    }
    state.set(node, 2);
    return false;
  };
  for (const id of graph.keys()) {
    if (dfs(id)) return true;
  }
  return false;
}

export class PyramidService {
  constructor(private readonly db: SqlDatabase) {}

  public async getRoadmap(workspaceName: string): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    const meta = (await this.db.prepare('SELECT title, vision, seeded FROM roadmap_meta WHERE id = 1').get<MetaRow>()) ?? {
      title: `Архитектурная пирамида: ${workspaceName}`,
      vision: '',
      seeded: 0,
    };

    const layerRows = await this.db
      .prepare('SELECT id, level, title, subtitle, color FROM roadmap_layers ORDER BY level ASC, id ASC')
      .all<LayerRow>();
    const blockRows = await this.db
      .prepare(
        'SELECT id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json FROM roadmap_blocks ORDER BY position ASC, id ASC',
      )
      .all<BlockRow>();

    const allTaskIds = new Set<string>();
    const parsedBlocks = blockRows.map((row) => {
      const taskIds = parseJsonStringArray(row.task_ids_json);
      for (const id of taskIds) allTaskIds.add(id);
      return {
        row,
        tags: parseJsonStringArray(row.tags_json),
        dependsOn: parseJsonStringArray(row.depends_on_json),
        taskIds,
        manualStatus: normalizeManualStatus(row.manual_status),
      };
    });

    const taskMap = await this.loadTasksByIds(Array.from(allTaskIds));
    const layerById = new Map(layerRows.map((layer) => [layer.id, layer]));
    const blockById = new Map(parsedBlocks.map((entry) => [entry.row.id, entry]));

    const isDoneMap = new Map<string, boolean>();
    const isInProgressMap = new Map<string, boolean>();
    const linkedTasksMap = new Map<string, PyramidLinkedTask[]>();
    const progressMap = new Map<string, { done: number; total: number }>();

    for (const entry of parsedBlocks) {
      const linked: PyramidLinkedTask[] = entry.taskIds.map((taskId) => {
        const found = taskMap.get(taskId);
        if (found) {
          return {
            id: found.id,
            title: found.title,
            status: found.status,
            type: found.type,
            exists: true,
          };
        }
        return {
          id: taskId,
          title: taskId,
          status: 'backlog',
          type: 'task',
          exists: false,
        };
      });
      linkedTasksMap.set(entry.row.id, linked);

      const existingTasks = linked.filter((t) => t.exists);
      if (existingTasks.length > 0) {
        const doneCount = existingTasks.filter((t) => t.status === 'done').length;
        const activeCount = existingTasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length;
        progressMap.set(entry.row.id, { done: doneCount, total: existingTasks.length });
        isDoneMap.set(entry.row.id, doneCount === existingTasks.length || entry.manualStatus === 'done');
        isInProgressMap.set(entry.row.id, activeCount > 0 || entry.manualStatus === 'in_progress');
      } else {
        const isDone = entry.manualStatus === 'done';
        progressMap.set(entry.row.id, { done: isDone ? 1 : 0, total: 1 });
        isDoneMap.set(entry.row.id, isDone);
        isInProgressMap.set(entry.row.id, entry.manualStatus === 'in_progress');
      }
    }

    const computedBlocksByLayer = new Map<string, PyramidBlock[]>();
    let doneBlocks = 0;
    let inProgressBlocks = 0;
    let readyBlocks = 0;
    let lockedBlocks = 0;

    for (const entry of parsedBlocks) {
      const blockedBy: PyramidBlockerRef[] = [];
      for (const depId of entry.dependsOn) {
        const dep = blockById.get(depId);
        if (!dep) continue;
        if (!isDoneMap.get(depId)) {
          const depLayer = layerById.get(dep.row.layer_id);
          blockedBy.push({
            id: dep.row.id,
            title: dep.row.title,
            layerTitle: depLayer?.title ?? '',
          });
        }
      }

      let computedStatus: PyramidBlockComputedStatus;
      if (isDoneMap.get(entry.row.id)) {
        computedStatus = 'done';
        doneBlocks += 1;
      } else if (blockedBy.length > 0) {
        computedStatus = 'locked';
        lockedBlocks += 1;
      } else if (isInProgressMap.get(entry.row.id)) {
        computedStatus = 'in_progress';
        inProgressBlocks += 1;
      } else {
        computedStatus = 'ready';
        readyBlocks += 1;
      }

      const block: PyramidBlock = {
        id: entry.row.id,
        layerId: entry.row.layer_id,
        title: entry.row.title,
        description: entry.row.description,
        position: entry.row.position,
        manualStatus: entry.manualStatus,
        tags: entry.tags,
        dependsOn: entry.dependsOn,
        taskIds: entry.taskIds,
        computedStatus,
        blockedBy,
        linkedTasks: linkedTasksMap.get(entry.row.id) ?? [],
        progress: progressMap.get(entry.row.id) ?? { done: 0, total: 1 },
      };

      const list = computedBlocksByLayer.get(entry.row.layer_id) ?? [];
      list.push(block);
      computedBlocksByLayer.set(entry.row.layer_id, list);
    }

    const layers: PyramidLayer[] = layerRows.map((layer) => {
      const blocks = computedBlocksByLayer.get(layer.id) ?? [];
      const done = blocks.filter((b) => b.computedStatus === 'done').length;
      return {
        id: layer.id,
        level: layer.level,
        title: layer.title,
        subtitle: layer.subtitle,
        color: layer.color,
        blocks,
        progress: { done, total: blocks.length },
      };
    });

    return {
      workspace: workspaceName,
      title: meta.title,
      vision: meta.vision,
      layers,
      stats: {
        totalBlocks: parsedBlocks.length,
        doneBlocks,
        inProgressBlocks,
        readyBlocks,
        lockedBlocks,
      },
    };
  }

  public async updateMeta(workspaceName: string, input: UpdatePyramidMetaInput): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    const current = await this.db.prepare('SELECT title, vision FROM roadmap_meta WHERE id = 1').get<MetaRow>();
    const title =
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim()
        : (current?.title ?? `Архитектурная пирамида: ${workspaceName}`);
    const vision = typeof input.vision === 'string' ? input.vision.trim() : (current?.vision ?? '');
    await this.db.prepare('UPDATE roadmap_meta SET title = ?, vision = ? WHERE id = 1').run([title, vision]);
    return await this.getRoadmap(workspaceName);
  }

  public async createLayer(workspaceName: string, input: CreatePyramidLayerInput): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    const title = input.title?.trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название слоя обязательно.');

    const maxLevelRow = await this.db.prepare('SELECT COALESCE(MAX(level), 0) AS max_level FROM roadmap_layers').get<{ max_level: number }>();
    const level =
      typeof input.level === 'number' && Number.isFinite(input.level) ? Math.max(1, Math.round(input.level)) : (maxLevelRow?.max_level ?? 0) + 1;
    const id = `layer-${crypto.randomBytes(4).toString('hex')}`;
    const subtitle = input.subtitle?.trim() ?? '';
    const color = input.color?.trim() || '#3b82f6';

    await this.db
      .prepare('INSERT INTO roadmap_layers (id, level, title, subtitle, color) VALUES (?, ?, ?, ?, ?)')
      .run([id, level, title, subtitle, color]);
    return await this.getRoadmap(workspaceName);
  }

  public async updateLayer(workspaceName: string, layerId: string, input: UpdatePyramidLayerInput): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    const existing = await this.db.prepare('SELECT id, level, title, subtitle, color FROM roadmap_layers WHERE id = ?').get<LayerRow>([layerId]);
    if (!existing) throw new TrackerError('ROADMAP_NOT_FOUND', `Слой ${layerId} не найден.`);

    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : existing.title;
    const subtitle = typeof input.subtitle === 'string' ? input.subtitle.trim() : existing.subtitle;
    const color = typeof input.color === 'string' && input.color.trim() ? input.color.trim() : existing.color;
    const level = typeof input.level === 'number' && Number.isFinite(input.level) ? Math.max(1, Math.round(input.level)) : existing.level;

    await this.db
      .prepare('UPDATE roadmap_layers SET title = ?, subtitle = ?, color = ?, level = ? WHERE id = ?')
      .run([title, subtitle, color, level, layerId]);
    return await this.getRoadmap(workspaceName);
  }

  public async deleteLayer(workspaceName: string, layerId: string): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    await this.db.transaction(async () => {
      const blocksInLayer = await this.db.prepare('SELECT id FROM roadmap_blocks WHERE layer_id = ?').all<{ id: string }>([layerId]);
      const removedIds = new Set(blocksInLayer.map((b) => b.id));
      await this.db.prepare('DELETE FROM roadmap_layers WHERE id = ?').run([layerId]);
      if (removedIds.size > 0) {
        await this.cleanupRemovedDependencies(removedIds);
      }
    });
    return await this.getRoadmap(workspaceName);
  }

  public async createBlock(workspaceName: string, input: CreatePyramidBlockInput): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    const title = input.title?.trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название блока обязательно.');
    const layer = await this.db.prepare('SELECT id FROM roadmap_layers WHERE id = ?').get<{ id: string }>([input.layerId]);
    if (!layer) throw new TrackerError('ROADMAP_NOT_FOUND', `Слой ${input.layerId} не найден.`);

    const maxPosRow = await this.db
      .prepare('SELECT COALESCE(MAX(position), -1) AS max_pos FROM roadmap_blocks WHERE layer_id = ?')
      .get<{ max_pos: number }>([input.layerId]);
    const position = (maxPosRow?.max_pos ?? -1) + 1;
    const id = `blk-${crypto.randomBytes(4).toString('hex')}`;
    const description = input.description?.trim() ?? '';
    const manualStatus = normalizeManualStatus(input.manualStatus ?? 'planned');
    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
    const dependsOn = Array.from(new Set((input.dependsOn ?? []).filter((d) => typeof d === 'string' && d.trim().length > 0 && d !== id)));
    const taskIds = Array.from(new Set((input.taskIds ?? []).map((t) => t.trim()).filter(Boolean)));

    await this.db
      .prepare(
        'INSERT INTO roadmap_blocks (id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run([
        id,
        input.layerId,
        title,
        description,
        position,
        manualStatus,
        JSON.stringify(tags),
        JSON.stringify(dependsOn),
        JSON.stringify(taskIds),
      ]);

    return await this.getRoadmap(workspaceName);
  }

  public async updateBlock(workspaceName: string, blockId: string, input: UpdatePyramidBlockInput): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    const existing = await this.db
      .prepare(
        'SELECT id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json FROM roadmap_blocks WHERE id = ?',
      )
      .get<BlockRow>([blockId]);
    if (!existing) throw new TrackerError('ROADMAP_NOT_FOUND', `Блок ${blockId} не найден.`);

    const layerId = typeof input.layerId === 'string' && input.layerId.trim() ? input.layerId.trim() : existing.layer_id;
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : existing.title;
    const description = typeof input.description === 'string' ? input.description.trim() : existing.description;
    const manualStatus = input.manualStatus ? normalizeManualStatus(input.manualStatus) : normalizeManualStatus(existing.manual_status);
    const tags = input.tags
      ? Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)))
      : parseJsonStringArray(existing.tags_json);
    const dependsOn = input.dependsOn
      ? Array.from(new Set(input.dependsOn.filter((d) => typeof d === 'string' && d.trim().length > 0 && d !== blockId)))
      : parseJsonStringArray(existing.depends_on_json);
    const taskIds = input.taskIds
      ? Array.from(new Set(input.taskIds.map((t) => t.trim()).filter(Boolean)))
      : parseJsonStringArray(existing.task_ids_json);

    if (input.dependsOn && (await this.wouldCreateCycle(blockId, dependsOn))) {
      throw new TrackerError('VALIDATION_FAILED', 'Обнаружена циклическая зависимость между блоками пирамиды.');
    }

    await this.db
      .prepare(
        'UPDATE roadmap_blocks SET layer_id = ?, title = ?, description = ?, manual_status = ?, tags_json = ?, depends_on_json = ?, task_ids_json = ? WHERE id = ?',
      )
      .run([
        layerId,
        title,
        description,
        manualStatus,
        JSON.stringify(tags),
        JSON.stringify(dependsOn),
        JSON.stringify(taskIds),
        blockId,
      ]);

    return await this.getRoadmap(workspaceName);
  }

  public async deleteBlock(workspaceName: string, blockId: string): Promise<PyramidRoadmap> {
    await this.ensureMeta(workspaceName);
    await this.db.transaction(async () => {
      await this.db.prepare('DELETE FROM roadmap_blocks WHERE id = ?').run([blockId]);
      await this.cleanupRemovedDependencies(new Set([blockId]));
    });
    return await this.getRoadmap(workspaceName);
  }

  /** Полностью заменяет пирамиду пространства на новую (например, построенную агентами). */
  public async replacePyramid(workspaceName: string, input: ReplacePyramidInput): Promise<PyramidRoadmap> {
    const title = input.title?.trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название пирамиды обязательно.');
    if (!Array.isArray(input.layers) || input.layers.length === 0) {
      throw new TrackerError('VALIDATION_FAILED', 'Пирамида должна содержать хотя бы один слой.');
    }

    const usedLayerIds = new Set<string>();
    const usedBlockIds = new Set<string>();
    const normalizedLayers = input.layers.map((layer, layerIndex) => {
      const layerTitle = layer.title?.trim();
      if (!layerTitle) {
        throw new TrackerError('VALIDATION_FAILED', `Слой #${layerIndex + 1} должен иметь название.`);
      }
      let layerId = layer.id?.trim() || `l${String(layerIndex + 1).padStart(2, '0')}-${crypto.randomBytes(3).toString('hex')}`;
      while (usedLayerIds.has(layerId)) {
        layerId = `layer-${crypto.randomBytes(4).toString('hex')}`;
      }
      usedLayerIds.add(layerId);

      const level =
        typeof layer.level === 'number' && Number.isFinite(layer.level) && layer.level >= 1
          ? Math.round(layer.level)
          : layerIndex + 1;
      const color = layer.color?.trim() || DEFAULT_LAYER_COLORS[layerIndex % DEFAULT_LAYER_COLORS.length];
      const subtitle = layer.subtitle?.trim() ?? '';

      const blocks = (layer.blocks ?? []).map((block: ReplacePyramidBlockInput, blockIndex: number) => {
        const blockTitle = block.title?.trim();
        if (!blockTitle) {
          throw new TrackerError('VALIDATION_FAILED', `Блок #${blockIndex + 1} в слое «${layerTitle}» должен иметь название.`);
        }
        let blockId = block.id?.trim() || `blk-${crypto.randomBytes(4).toString('hex')}`;
        while (usedBlockIds.has(blockId)) {
          blockId = `blk-${crypto.randomBytes(4).toString('hex')}`;
        }
        usedBlockIds.add(blockId);
        return {
          id: blockId,
          title: blockTitle,
          description: block.description?.trim() ?? '',
          position: blockIndex,
          manualStatus: normalizeManualStatus(block.manualStatus ?? 'planned'),
          tags: Array.from(new Set((block.tags ?? []).map((t: string) => t.trim()).filter(Boolean))),
          rawDependsOn: Array.from(new Set((block.dependsOn ?? []).map((d: string) => d.trim()).filter((d: string) => d && d !== blockId))),
          taskIds: Array.from(new Set((block.taskIds ?? []).map((t: string) => t.trim()).filter(Boolean))),
        };
      });

      return { id: layerId, level, title: layerTitle, subtitle, color, blocks };
    });

    const depGraph = new Map<string, string[]>();
    for (const layer of normalizedLayers) {
      for (const block of layer.blocks) {
        const validDeps = block.rawDependsOn.filter((dep: string) => usedBlockIds.has(dep));
        depGraph.set(block.id, validDeps);
      }
    }
    if (hasDependencyCycle(depGraph)) {
      throw new TrackerError('VALIDATION_FAILED', 'Обнаружена циклическая зависимость между блоками пирамиды.');
    }

    const vision = input.vision?.trim() ?? '';
    await this.db.transaction(async () => {
      await this.db.prepare('DELETE FROM roadmap_blocks').run();
      await this.db.prepare('DELETE FROM roadmap_layers').run();
      await this.db.prepare('DELETE FROM roadmap_meta').run();
      await this.db.prepare('INSERT INTO roadmap_meta (id, title, vision, seeded) VALUES (1, ?, ?, 0)').run([title, vision]);

      const insertLayer = this.db.prepare('INSERT INTO roadmap_layers (id, level, title, subtitle, color) VALUES (?, ?, ?, ?, ?)');
      const insertBlock = this.db.prepare(
        'INSERT INTO roadmap_blocks (id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );

      for (const layer of normalizedLayers) {
        await insertLayer.run([layer.id, layer.level, layer.title, layer.subtitle, layer.color]);
        for (const block of layer.blocks) {
          await insertBlock.run([
            block.id,
            layer.id,
            block.title,
            block.description,
            block.position,
            block.manualStatus,
            JSON.stringify(block.tags),
            JSON.stringify(depGraph.get(block.id) ?? []),
            JSON.stringify(block.taskIds),
          ]);
        }
      }
    });

    return await this.getRoadmap(workspaceName);
  }

  /** Сбрасывает пирамиду текущего пространства в пустое состояние. */
  public async resetPyramid(workspaceName: string): Promise<PyramidRoadmap> {
    await this.db.transaction(async () => {
      await this.db.prepare('DELETE FROM roadmap_blocks').run();
      await this.db.prepare('DELETE FROM roadmap_layers').run();
      await this.db.prepare('DELETE FROM roadmap_meta').run();
      await this.db
        .prepare('INSERT INTO roadmap_meta (id, title, vision, seeded) VALUES (1, ?, ?, 0)')
        .run([`Архитектурная пирамида: ${workspaceName}`, '']);
    });
    return await this.getRoadmap(workspaceName);
  }

  private async ensureMeta(workspaceName: string): Promise<void> {
    const meta = await this.db.prepare('SELECT title, vision, seeded FROM roadmap_meta WHERE id = 1').get<MetaRow>();
    if (meta) return;
    await this.db
      .prepare('INSERT INTO roadmap_meta (id, title, vision, seeded) VALUES (1, ?, ?, 0)')
      .run([`Архитектурная пирамида: ${workspaceName}`, '']);
  }

  private async loadTasksByIds(ids: readonly string[]): Promise<Map<string, TaskLookupRow>> {
    const map = new Map<string, TaskLookupRow>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await this.db
      .prepare(`SELECT id, title, status, type FROM tasks WHERE id IN (${placeholders})`)
      .all<TaskLookupRow>(ids);
    for (const row of rows) {
      map.set(row.id, row);
    }
    return map;
  }

  private async cleanupRemovedDependencies(removedIds: ReadonlySet<string>): Promise<void> {
    const rows = await this.db.prepare('SELECT id, depends_on_json FROM roadmap_blocks').all<{ id: string; depends_on_json: string }>();
    const update = this.db.prepare('UPDATE roadmap_blocks SET depends_on_json = ? WHERE id = ?');
    for (const row of rows) {
      const deps = parseJsonStringArray(row.depends_on_json);
      const filtered = deps.filter((d) => !removedIds.has(d));
      if (filtered.length !== deps.length) {
        await update.run([JSON.stringify(filtered), row.id]);
      }
    }
  }

  private async wouldCreateCycle(startId: string, newDeps: readonly string[]): Promise<boolean> {
    const rows = await this.db.prepare('SELECT id, depends_on_json FROM roadmap_blocks').all<{ id: string; depends_on_json: string }>();
    const graph = new Map<string, string[]>();
    for (const row of rows) {
      graph.set(row.id, row.id === startId ? [...newDeps] : parseJsonStringArray(row.depends_on_json));
    }

    const visited = new Set<string>();
    const stack = [...newDeps];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === startId) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of graph.get(current) ?? []) {
        stack.push(next);
      }
    }
    return false;
  }
}
