import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AutoCompleteModule, type AutoCompleteCompleteEvent } from 'primeng/autocomplete';
import { ButtonModule } from 'primeng/button';
import { ChipModule } from 'primeng/chip';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { TextareaModule } from 'primeng/textarea';
import { TagModule } from 'primeng/tag';
import { TooltipModule } from 'primeng/tooltip';
import { SelectModule } from 'primeng/select';
import { MultiSelectModule } from 'primeng/multiselect';
import { CheckboxModule } from 'primeng/checkbox';
import { TaskDialogComponent } from '../task-dialog/task-dialog.component';
import { PyramidApiService } from '../../services/pyramid.service';
import { WorkspaceService } from '../../services/workspace.service';
import { TrackerStore } from '../../services/tracker-store.service';
import {
  appendUniqueValue,
  buildBlockPayload,
  buildBlockTaskChips,
  buildSelectedBlockTaskOptions,
  filterBlockTagSuggestions,
  filterBlockTaskOptions,
  removeValue,
  resolveBlockTaskId,
  type BlockTaskChip,
  type BlockTaskOption,
} from './pyramid-block-editor';
import {
  buildPyramidGenerationPrompt,
  type PyramidBlock,
  type PyramidBlockComputedStatus,
  type PyramidBlockStatus,
  type PyramidGenerationBrief,
  type PyramidGenerationDepth,
  type PyramidLayer,
} from '../../../../../shared/roadmap-pyramid';

const LAYER_COLORS = [
  '#0284c7',
  '#0ea5e9',
  '#2563eb',
  '#4f46e5',
  '#6366f1',
  '#7c3aed',
  '#9333ea',
  '#c026d3',
  '#db2777',
  '#ea580c',
  '#d97706',
  '#10b981',
];

@Component({
  selector: 'sat-roadmap-pyramid',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    AutoCompleteModule,
    ButtonModule,
    ChipModule,
    DialogModule,
    InputTextModule,
    TextareaModule,
    TagModule,
    TooltipModule,
    SelectModule,
    MultiSelectModule,
    CheckboxModule,
    TaskDialogComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './roadmap-pyramid.component.html',
  styleUrl: './roadmap-pyramid.component.scss',
})
export class RoadmapPyramidComponent {
  public readonly api = inject(PyramidApiService);
  public readonly ws = inject(WorkspaceService);
  public readonly store = inject(TrackerStore);

  public readonly layerColors = LAYER_COLORS;
  public readonly hoveredBlockId = signal<string | null>(null);
  public readonly selectedBlockId = signal<string | null>(null);
  public readonly actionError = signal<string | null>(null);
  public readonly saving = signal(false);

  // Filters & view controls
  public readonly searchQuery = signal('');
  public readonly statusFilter = signal<'all' | PyramidBlockComputedStatus>('all');
  public readonly tagFilter = signal<string | null>(null);
  public readonly compactMode = signal(false);

  // Dialogs
  public readonly metaDialogVisible = signal(false);
  public readonly layerDialogVisible = signal(false);
  public readonly blockEditDialogVisible = signal(false);
  public readonly generateDialogVisible = signal(false);

  // Agent generation wizard form (наводящие вопросы)
  public readonly briefGoal = signal('');
  public readonly briefAudience = signal('');
  public readonly briefStage = signal('');
  public readonly briefConstraints = signal('');
  public readonly briefDepth = signal<PyramidGenerationDepth>('compact');
  public readonly briefAskQuestionsFirst = signal(true);
  public readonly briefNotes = signal('');
  public readonly generateError = signal<string | null>(null);
  public readonly promptCopied = signal(false);
  public readonly questionAnswers = signal<Record<number, string>>({});

  public readonly depthOptions: Array<{ label: string; value: PyramidGenerationDepth }> = [
    { label: 'Компактная (4–6 слоёв — ключевые опоры и цель)', value: 'compact' },
    { label: 'Подробная (6–10 слоёв — полная карта архитектуры)', value: 'detailed' },
  ];

  public readonly generation = this.api.generation;
  public readonly openGenerationQuestions = computed(() =>
    (this.generation()?.questions ?? []).filter((q) => !q.answer),
  );
  public readonly canSubmitAnswers = computed(() => {
    const open = this.openGenerationQuestions();
    if (open.length === 0) return false;
    const answers = this.questionAnswers();
    return open.every((q) => (answers[q.id] ?? '').trim().length > 0);
  });

  // Meta form
  public readonly metaTitle = signal('');
  public readonly metaVision = signal('');

  // Layer form
  public readonly editingLayerId = signal<string | null>(null);
  public readonly layerTitle = signal('');
  public readonly layerSubtitle = signal('');
  public readonly layerColor = signal('#3b82f6');
  public readonly layerLevel = signal<number>(1);

  // Block form
  public readonly editingBlockId = signal<string | null>(null);
  public readonly blockLayerId = signal('');
  public readonly blockTitle = signal('');
  public readonly blockDescription = signal('');
  public readonly blockManualStatus = signal<PyramidBlockStatus>('planned');
  public readonly blockDependsOn = signal<string[]>([]);
  /** Теги/аспекты блока: чипы внутри поля + список с галочками (p-autocomplete multiple). */
  public readonly blockTags = signal<readonly string[]>([]);
  public readonly blockTagSuggestions = signal<string[]>([]);
  /** Текст, набранный в поле тегов: из него создаётся новый тег. */
  public readonly blockTagQuery = signal('');
  /** Привязанные задачи блока: выбираются из реальных карточек пространства. */
  public readonly blockTaskIds = signal<readonly string[]>([]);
  public readonly blockTaskSuggestions = signal<BlockTaskOption[]>([]);
  /** Текст в поле задач: по нему работает привязка с Enter. */
  public readonly blockTaskQuery = signal('');

  public readonly manualStatusOptions: Array<{ label: string; value: PyramidBlockStatus }> = [
    { label: 'В планах', value: 'planned' },
    { label: 'В работе', value: 'in_progress' },
    { label: 'Реализовано', value: 'done' },
  ];

  public readonly roadmap = this.api.roadmap;

  /** Слои от вершины (максимальный level) к фундаменту (level 1). */
  public readonly layersTopDown = computed<readonly PyramidLayer[]>(() => {
    const data = this.roadmap();
    if (!data) return [];
    return [...data.layers].sort((a, b) => b.level - a.level);
  });

  public readonly allBlocks = computed<readonly PyramidBlock[]>(() => {
    const data = this.roadmap();
    if (!data) return [];
    return data.layers.flatMap((layer) => layer.blocks);
  });

  public readonly availableTags = computed<readonly string[]>(() => {
    const counts = new Map<string, number>();
    for (const block of this.allBlocks()) {
      for (const tag of block.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag]) => tag);
  });

  public readonly totalLinkedTasksCount = computed<number>(() => {
    const ids = new Set<string>();
    for (const block of this.allBlocks()) {
      for (const taskId of block.taskIds) ids.add(taskId);
    }
    return ids.size;
  });

  public readonly hasActiveFilter = computed(
    () => this.searchQuery().trim().length > 0 || this.statusFilter() !== 'all' || this.tagFilter() !== null,
  );

  public readonly matchingBlockIds = computed<ReadonlySet<string>>(() => {
    const query = this.searchQuery().trim().toLowerCase();
    const status = this.statusFilter();
    const tag = this.tagFilter();
    const matched = new Set<string>();

    for (const block of this.allBlocks()) {
      if (status !== 'all' && block.computedStatus !== status) continue;
      if (tag && !(block.tags ?? []).includes(tag)) continue;
      if (query) {
        const inTitle = block.title.toLowerCase().includes(query);
        const inDesc = block.description.toLowerCase().includes(query);
        const inTags = (block.tags ?? []).some((t) => t.toLowerCase().includes(query));
        const inTasks = block.linkedTasks.some(
          (t) => t.id.toLowerCase().includes(query) || t.title.toLowerCase().includes(query),
        );
        if (!inTitle && !inDesc && !inTags && !inTasks) continue;
      }
      matched.add(block.id);
    }
    return matched;
  });

  public readonly selectedBlock = computed<PyramidBlock | null>(() => {
    const id = this.selectedBlockId();
    if (!id) return null;
    return this.allBlocks().find((b) => b.id === id) ?? null;
  });

  /** Блоки основания, на которые опирается подсвеченный блок. */
  public readonly highlightedDepIds = computed<ReadonlySet<string>>(() => {
    const focusId = this.hoveredBlockId() ?? this.selectedBlockId();
    if (!focusId) return new Set();
    const block = this.allBlocks().find((b) => b.id === focusId);
    if (!block) return new Set();
    return new Set(block.dependsOn);
  });

  /** Верхние блоки, которые разблокируются после завершения подсвеченного блока. */
  public readonly highlightedDependentIds = computed<ReadonlySet<string>>(() => {
    const focusId = this.hoveredBlockId() ?? this.selectedBlockId();
    if (!focusId) return new Set();
    const dependents = new Set<string>();
    for (const block of this.allBlocks()) {
      if (block.dependsOn.includes(focusId)) {
        dependents.add(block.id);
      }
    }
    return dependents;
  });

  public readonly selectedDependents = computed<readonly PyramidBlock[]>(() => {
    const id = this.selectedBlockId();
    if (!id) return [];
    return this.allBlocks().filter((b) => b.dependsOn.includes(id));
  });

  public readonly completionPercent = computed<number>(() => {
    const stats = this.roadmap()?.stats;
    if (!stats || stats.totalBlocks === 0) return 0;
    return Math.round((stats.doneBlocks / stats.totalBlocks) * 100);
  });

  public readonly layerSelectOptions = computed(() =>
    (this.roadmap()?.layers ?? []).map((layer) => ({
      label: `Уровень ${layer.level}: ${layer.title}`,
      value: layer.id,
    })),
  );

  public readonly dependencyOptions = computed(() => {
    const currentId = this.editingBlockId();
    const layers = this.roadmap()?.layers ?? [];
    return layers.flatMap((layer) =>
      layer.blocks
        .filter((b) => b.id !== currentId)
        .map((b) => ({
          label: `[Ур.${layer.level}] ${b.title}`,
          value: b.id,
        })),
    );
  });

  /** Выбранные задачи блока с названиями из текущего пространства. */
  public readonly blockTaskChips = computed<readonly BlockTaskChip[]>(() =>
    buildBlockTaskChips(this.blockTaskIds(), this.store.tasks()),
  );

  /** Значение p-autocomplete для задач: выбранные карточки в форме опций списка. */
  public readonly blockTaskSelection = computed<BlockTaskOption[]>(() =>
    buildSelectedBlockTaskOptions(this.blockTaskChips()),
  );

  /** Можно ли создать тег из набранного текста (такого тега ещё нет). */
  public readonly canCreateBlockTag = computed<boolean>(() => {
    const query = this.blockTagQuery().trim().toLowerCase();
    if (!query) return false;
    if (this.blockTags().some((tag) => tag.toLowerCase() === query)) return false;
    return !this.knownBlockTags().some((tag) => tag.toLowerCase() === query);
  });

  constructor() {
    effect(() => {
      this.ws.current();
      this.selectedBlockId.set(null);
      this.questionAnswers.set({});
      void this.api.load();
    });

    effect((onCleanup) => {
      const state = this.generation()?.state;
      if (state !== 'queued' && state !== 'running') return;
      const timer = setInterval(() => {
        void this.api.loadGeneration().then((next) => {
          if (next && (next.state === 'applied' || next.state === 'ready_to_apply')) {
            void this.api.load();
          }
        });
      }, 4000);
      onCleanup(() => clearInterval(timer));
    });
  }

  /** Выраженная трапеция пирамиды: вершина ~42%, фундамент 100%. */
  public layerWidthPercent(indexFromTop: number, totalLayers: number): number {
    if (totalLayers <= 1) return 100;
    const ratio = indexFromTop / (totalLayers - 1);
    return Math.round(42 + ratio * 58);
  }

  public clearFilters(): void {
    this.searchQuery.set('');
    this.statusFilter.set('all');
    this.tagFilter.set(null);
  }

  public statusLabel(status: PyramidBlockComputedStatus): string {
    switch (status) {
      case 'done':
        return 'Реализовано';
      case 'in_progress':
        return 'В работе';
      case 'ready':
        return 'Доступно';
      case 'locked':
        return 'Заблокировано';
    }
  }

  public statusSeverity(status: PyramidBlockComputedStatus): 'success' | 'info' | 'warn' | 'secondary' {
    switch (status) {
      case 'done':
        return 'success';
      case 'in_progress':
        return 'info';
      case 'ready':
        return 'warn';
      case 'locked':
        return 'secondary';
    }
  }

  public selectBlock(block: PyramidBlock): void {
    this.actionError.set(null);
    this.selectedBlockId.set(block.id);
  }

  public selectBlockById(blockId: string): void {
    this.actionError.set(null);
    this.selectedBlockId.set(blockId);
  }

  /** Карточка задачи открывается сайдбаром поверх пирамиды, не уводя со страницы. */
  public async openTask(taskId: string): Promise<void> {
    this.actionError.set(null);
    await this.store.openCard(taskId);
  }

  public closeTask(): void {
    this.store.closeCard();
  }

  public async quickSetStatus(block: PyramidBlock, target: PyramidBlockStatus): Promise<void> {
    if (block.computedStatus === 'locked' && (target === 'in_progress' || target === 'done')) {
      this.actionError.set('Нельзя запустить или закрыть блок, пока не реализовано его основание.');
      return;
    }
    this.saving.set(true);
    this.actionError.set(null);
    try {
      await this.api.updateBlock(block.id, { manualStatus: target });
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : 'Не удалось обновить статус блока.');
    } finally {
      this.saving.set(false);
    }
  }

  public openMetaDialog(): void {
    const data = this.roadmap();
    this.metaTitle.set(data?.title ?? '');
    this.metaVision.set(data?.vision ?? '');
    this.metaDialogVisible.set(true);
  }

  public async saveMeta(): Promise<void> {
    this.saving.set(true);
    try {
      await this.api.updateMeta({ title: this.metaTitle(), vision: this.metaVision() });
      this.metaDialogVisible.set(false);
    } finally {
      this.saving.set(false);
    }
  }

  public openCreateLayerDialog(): void {
    const layers = this.roadmap()?.layers ?? [];
    const nextLevel = layers.reduce((max, l) => Math.max(max, l.level), 0) + 1;
    this.editingLayerId.set(null);
    this.layerTitle.set('');
    this.layerSubtitle.set('');
    this.layerLevel.set(nextLevel);
    this.layerColor.set(LAYER_COLORS[(nextLevel - 1) % LAYER_COLORS.length]);
    this.layerDialogVisible.set(true);
  }

  public openEditLayerDialog(layer: PyramidLayer, event: Event): void {
    event.stopPropagation();
    this.editingLayerId.set(layer.id);
    this.layerTitle.set(layer.title);
    this.layerSubtitle.set(layer.subtitle);
    this.layerLevel.set(layer.level);
    this.layerColor.set(layer.color);
    this.layerDialogVisible.set(true);
  }

  public async saveLayer(): Promise<void> {
    const title = this.layerTitle().trim();
    if (!title) return;
    this.saving.set(true);
    try {
      const id = this.editingLayerId();
      if (id) {
        await this.api.updateLayer(id, {
          title,
          subtitle: this.layerSubtitle(),
          color: this.layerColor(),
          level: this.layerLevel(),
        });
      } else {
        await this.api.createLayer({
          title,
          subtitle: this.layerSubtitle(),
          color: this.layerColor(),
          level: this.layerLevel(),
        });
      }
      this.layerDialogVisible.set(false);
    } finally {
      this.saving.set(false);
    }
  }

  public async deleteLayer(layer: PyramidLayer, event: Event): Promise<void> {
    event.stopPropagation();
    if (!confirm(`Удалить слой «${layer.title}» и все его блоки?`)) return;
    this.saving.set(true);
    try {
      await this.api.deleteLayer(layer.id);
      if (this.selectedBlock()?.layerId === layer.id) {
        this.selectedBlockId.set(null);
      }
    } finally {
      this.saving.set(false);
    }
  }

  public openCreateBlockDialog(layerId: string, event?: Event): void {
    event?.stopPropagation();
    this.editingBlockId.set(null);
    this.blockLayerId.set(layerId);
    this.blockTitle.set('');
    this.blockDescription.set('');
    this.blockManualStatus.set('planned');
    this.blockTags.set([]);
    this.blockTagQuery.set('');
    this.blockTagSuggestions.set([]);
    this.blockDependsOn.set([]);
    this.blockTaskIds.set([]);
    this.blockTaskQuery.set('');
    this.blockTaskSuggestions.set([]);
    this.actionError.set(null);
    this.blockEditDialogVisible.set(true);
  }

  public openEditBlockDialog(block: PyramidBlock): void {
    this.editingBlockId.set(block.id);
    this.blockLayerId.set(block.layerId);
    this.blockTitle.set(block.title);
    this.blockDescription.set(block.description);
    this.blockManualStatus.set(block.manualStatus);
    this.blockTags.set([...(block.tags ?? [])]);
    this.blockTagQuery.set('');
    this.blockTagSuggestions.set([]);
    this.blockDependsOn.set([...block.dependsOn]);
    this.blockTaskIds.set([...block.taskIds]);
    this.blockTaskQuery.set('');
    this.blockTaskSuggestions.set([]);
    this.actionError.set(null);
    this.blockEditDialogVisible.set(true);
  }

  // ------------------------------- редактор тегов блока (p-autocomplete multiple)

  /** Все известные теги: из блоков пирамиды и из реестра тегов трекера. */
  public readonly knownBlockTags = computed<readonly string[]>(() => [
    ...this.availableTags(),
    ...this.store.tags().map((tag) => tag.name),
  ]);

  /** Подсказки тегов: уже встречались в пирамиде или в реестре тегов трекера. */
  public filterBlockTagSuggestions(event: AutoCompleteCompleteEvent): void {
    this.blockTagQuery.set(event.query);
    this.blockTagSuggestions.set(filterBlockTagSuggestions(this.knownBlockTags(), event.query));
  }

  /** Модель p-autocomplete: массив тегов (строки). */
  public setBlockTagSelection(value: unknown): void {
    const list = Array.isArray(value) ? value : [];
    const tags = list
      .map((item) => (typeof item === 'string' ? item : ''))
      .map((tag) => tag.trim())
      .filter(Boolean);
    this.blockTags.set(Array.from(new Set(tags)));
  }

  public isBlockTagSelected(tag: string): boolean {
    return this.blockTags().includes(tag);
  }

  /** Enter и кнопка «Создать тег»: существующий тег выбирается, новый — создаётся. */
  public attachBlockTagFromQuery(): void {
    const query = this.blockTagQuery().trim();
    if (!query) return;
    const existing = this.knownBlockTags().find((tag) => tag.toLowerCase() === query.toLowerCase());
    const tag = existing ?? query;
    this.blockTags.update((current) => appendUniqueValue(current, tag));
    this.blockTagQuery.set('');
    this.blockTagSuggestions.update((list) => (list.includes(tag) ? list : [...list, tag]));
  }

  public removeBlockTag(tag: string): void {
    this.blockTags.update((current) => removeValue(current, tag));
  }

  // ----------------------------- редактор задач блока (p-autocomplete multiple)

  /** Поиск задачи по номеру или названию среди карточек пространства. */
  public filterBlockTaskSuggestions(event: AutoCompleteCompleteEvent): void {
    this.blockTaskQuery.set(event.query);
    this.blockTaskSuggestions.set(filterBlockTaskOptions(this.store.tasks(), event.query));
  }

  /** Модель p-autocomplete: массив выбранных карточек-опций. */
  public setBlockTaskSelection(value: unknown): void {
    const list = Array.isArray(value) ? value : [];
    const ids = list
      .map((item) => {
        if (typeof item === 'string') return resolveBlockTaskId(item, this.store.tasks()) ?? '';
        return (item as BlockTaskOption | undefined)?.id ?? '';
      })
      .map((id) => id.trim())
      .filter(Boolean);
    this.blockTaskIds.set(Array.from(new Set(ids)));
  }

  public isBlockTaskSelected(taskId: string): boolean {
    return this.blockTaskIds().includes(taskId);
  }

  /**
   * Привязка по Enter: если в поле набран точный номер карточки,
   * она добавляется, даже когда список подсказок не дал выбора.
   */
  public attachBlockTaskFromQuery(): void {
    const resolved = resolveBlockTaskId(this.blockTaskQuery(), this.store.tasks());
    if (!resolved) return;
    this.blockTaskIds.update((current) => appendUniqueValue(current, resolved));
  }

  public removeBlockTask(taskId: string): void {
    this.blockTaskIds.update((current) => removeValue(current, taskId));
  }

  public async saveBlock(): Promise<void> {
    const title = this.blockTitle().trim();
    if (!title || !this.blockLayerId()) return;
    const payload = buildBlockPayload({
      layerId: this.blockLayerId(),
      title,
      description: this.blockDescription(),
      manualStatus: this.blockManualStatus(),
      tags: this.blockTags(),
      dependsOn: this.blockDependsOn(),
      taskIds: this.blockTaskIds(),
    });

    this.saving.set(true);
    this.actionError.set(null);
    try {
      const id = this.editingBlockId();
      if (id) {
        await this.api.updateBlock(id, payload);
      } else {
        await this.api.createBlock(payload);
      }
      this.blockEditDialogVisible.set(false);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : 'Ошибка сохранения блока.');
    } finally {
      this.saving.set(false);
    }
  }

  public async deleteBlock(block: PyramidBlock): Promise<void> {
    if (!confirm(`Удалить блок «${block.title}»?`)) return;
    this.saving.set(true);
    try {
      await this.api.deleteBlock(block.id);
      if (this.selectedBlockId() === block.id) {
        this.selectedBlockId.set(null);
      }
    } finally {
      this.saving.set(false);
    }
  }

  public openGenerateDialog(): void {
    this.generateError.set(null);
    this.promptCopied.set(false);
    const currentVision = this.roadmap()?.vision?.trim() ?? '';
    if (!this.briefGoal().trim() && currentVision) {
      this.briefGoal.set(currentVision);
    }
    this.generateDialogVisible.set(true);
  }

  private currentBrief(): PyramidGenerationBrief {
    return {
      goal: this.briefGoal().trim() || undefined,
      audience: this.briefAudience().trim() || undefined,
      stage: this.briefStage().trim() || undefined,
      constraints: this.briefConstraints().trim() || undefined,
      depth: this.briefDepth(),
      askQuestionsFirst: this.briefAskQuestionsFirst(),
      notes: this.briefNotes().trim() || undefined,
    };
  }

  public async startAgentGeneration(): Promise<void> {
    this.generateError.set(null);
    try {
      await this.api.startGeneration(this.currentBrief());
      this.generateDialogVisible.set(false);
      await this.store.refresh();
    } catch (err) {
      this.generateError.set(err instanceof Error ? err.message : 'Не удалось запустить агентов.');
    }
  }

  public async copyExternalAgentPrompt(): Promise<void> {
    const prompt = buildPyramidGenerationPrompt(this.ws.current(), this.currentBrief());
    try {
      await navigator.clipboard.writeText(prompt);
      this.promptCopied.set(true);
      setTimeout(() => this.promptCopied.set(false), 2500);
    } catch {
      this.generateError.set('Не удалось скопировать промпт в буфер обмена.');
    }
  }

  public setQuestionAnswer(questionId: number, value: string): void {
    this.questionAnswers.update((current) => ({ ...current, [questionId]: value }));
  }

  public async submitGenerationAnswers(): Promise<void> {
    const gen = this.generation();
    if (!gen?.taskId) return;
    const open = this.openGenerationQuestions();
    const map = this.questionAnswers();
    const answers = open
      .map((q) => ({ questionId: q.id, answer: (map[q.id] ?? '').trim() }))
      .filter((item) => item.answer.length > 0);
    if (answers.length === 0) return;
    try {
      await this.api.answerGenerationQuestions({ taskId: gen.taskId, answers });
      this.questionAnswers.set({});
    } catch {
      // Ошибка отображается через api.error()
    }
  }

  public async applyGeneratedPyramid(): Promise<void> {
    const gen = this.generation();
    try {
      await this.api.applyGeneration(gen?.taskId ?? undefined);
      this.selectedBlockId.set(null);
    } catch {
      // Ошибка отображается через api.error()
    }
  }

  public async resetPyramid(): Promise<void> {
    if (!confirm('Очистить текущую пирамиду этого пространства? Задачи трекера затронуты не будут.')) return;
    this.saving.set(true);
    try {
      await this.api.reset();
      this.selectedBlockId.set(null);
    } finally {
      this.saving.set(false);
    }
  }
}
