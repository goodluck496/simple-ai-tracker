import {
  AgentRole,
  MergePolicy,
  RunStatus,
  type AgentProfile,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import {
  PYRAMID_GENERATION_TAG,
  buildPyramidGenerationPrompt,
  parsePyramidSpec,
  type AnswerPyramidQuestionsInput,
  type PyramidGenerationBrief,
  type PyramidGenerationState,
  type PyramidGenerationStatus,
  type PyramidRoadmap,
} from '../../../shared/roadmap-pyramid.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import type { AppContainer } from '../bootstrap/container.js';
import { TrackerError } from '../core/errors.js';
import { PyramidService } from './pyramid-service.js';

const ARCHITECT_PROFILE_ID = 'pyramid-architect';

function buildArchitectDraft(settings: AutomationSettings): AutomationSettings {
  const existingAnalyst = settings.agents.find((agent) => agent.role === AgentRole.Analyst);
  let architectId: string;
  let agents: AgentProfile[];

  if (existingAnalyst) {
    architectId = existingAnalyst.id;
    agents = settings.agents;
  } else {
    const baseAgent = settings.agents[0];
    if (!baseAgent) {
      throw new TrackerError(
        'VALIDATION_FAILED',
        'В команде пространства не настроен ни один агент. Добавьте агента на вкладке «Команда» или используйте MCP-инструмент tracker_set_roadmap_pyramid.',
      );
    }
    architectId = settings.agents.some((a) => a.id === ARCHITECT_PROFILE_ID)
      ? `${ARCHITECT_PROFILE_ID}-${Date.now().toString(36)}`
      : ARCHITECT_PROFILE_ID;
    const cloned: AgentProfile = {
      ...baseAgent,
      id: architectId,
      name: 'Архитектор пирамиды',
      role: AgentRole.Analyst,
      instructions:
        'Изучай структуру репозитория, стек, модули и задачи трекера. Задавай точные наводящие вопросы, если не хватает продуктового контекста, а затем формируй валидный JSON архитектурной пирамиды в поле plan.',
    };
    agents = [...settings.agents, cloned];
  }

  return {
    ...settings,
    agents,
    pipeline: [architectId],
    workflowGraph: undefined,
    routingProfileIds: undefined,
    mergePolicy: MergePolicy.Manual,
    checks: [],
  };
}

export class PyramidGenerationService {
  constructor(private readonly app: AppContainer) {}

  public async getStatus(workspaceName: string): Promise<PyramidGenerationStatus> {
    const [settings, hostStatus, tasks] = await Promise.all([
      this.app.automationService.settings(),
      this.app.automationService.projects.status(),
      this.app.taskService.listTasks({ tag: PYRAMID_GENERATION_TAG }),
    ]);

    const hasConfiguredAgent = settings.agents.length > 0;
    const hasRepositoryPath = settings.repositoryPath.trim().length > 0;
    const workerOnline = Boolean(hostStatus.online);

    const sorted = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const latest = sorted[0];
    if (!latest) {
      return {
        state: 'idle',
        taskId: null,
        taskTitle: null,
        runId: null,
        runStatus: null,
        summary: null,
        questions: [],
        workerOnline,
        hasConfiguredAgent,
        hasRepositoryPath,
        canApplyDraft: false,
        updatedAt: null,
      };
    }

    const [card, runs] = await Promise.all([
      this.app.taskService.getTaskCard(latest.id),
      this.app.automationService.list(latest.id),
    ]);

    const latestRun = [...runs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
    const parsedDraft = card.plan?.content ? parsePyramidSpec(card.plan.content) : null;
    const openQuestions = card.questions.filter((q) => !q.answer);

    let state: PyramidGenerationState = 'idle';
    if (openQuestions.length > 0) {
      state = 'questions';
    } else if (latestRun?.status === RunStatus.Queued) {
      state = 'queued';
    } else if (latestRun?.status === RunStatus.Running || latestRun?.status === RunStatus.Integrating) {
      state = 'running';
    } else if (
      latestRun?.status === RunStatus.Failed ||
      latestRun?.status === RunStatus.Cancelled ||
      latestRun?.status === RunStatus.MergeBlocked
    ) {
      state = 'failed';
    } else if (parsedDraft) {
      state = card.status === TaskStatus.Done ? 'applied' : 'ready_to_apply';
    } else if (latestRun?.status === RunStatus.Waiting) {
      state = 'questions';
    }

    return {
      state,
      taskId: card.id,
      taskTitle: card.title,
      runId: latestRun?.id ?? null,
      runStatus: latestRun?.status ?? null,
      summary: latestRun?.summary ?? null,
      questions: card.questions.map((q) => ({
        id: q.id,
        question: q.text,
        answer: q.answer,
        askedAt: q.createdAt,
      })),
      workerOnline,
      hasConfiguredAgent,
      hasRepositoryPath,
      canApplyDraft: Boolean(parsedDraft),
      updatedAt: latestRun?.updatedAt ?? card.updatedAt,
    };
  }

  public async startGeneration(workspaceName: string, brief: PyramidGenerationBrief): Promise<PyramidGenerationStatus> {
    const settings = await this.app.automationService.settings();
    if (!settings.repositoryPath.trim()) {
      throw new TrackerError(
        'VALIDATION_FAILED',
        'Не указана папка Git-проекта. Укажите путь к репозиторию в настройках проекта (вкладка «Автоматизация»), чтобы агенты могли изучить код.',
      );
    }

    const draftSettings = buildArchitectDraft(settings);
    const description = buildPyramidGenerationPrompt(workspaceName, brief);
    const task = await this.app.taskService.createTask({
      title: `Архитектурная пирамида пространства: ${workspaceName}`,
      description,
      type: 'task',
      tags: [PYRAMID_GENERATION_TAG],
      actor: 'user',
    });

    await this.app.automationService.enqueue(task.id, draftSettings, false);
    return await this.getStatus(workspaceName);
  }

  public async answerQuestions(
    workspaceName: string,
    input: AnswerPyramidQuestionsInput,
  ): Promise<PyramidGenerationStatus> {
    if (!input.taskId?.trim()) {
      throw new TrackerError('VALIDATION_FAILED', 'Не указан идентификатор задачи построения пирамиды.');
    }
    if (!Array.isArray(input.answers) || input.answers.length === 0) {
      throw new TrackerError('VALIDATION_FAILED', 'Укажите ответы хотя бы на один вопрос.');
    }

    await this.app.taskService.answerQuestions({
      id: input.taskId.trim(),
      answers: input.answers.map((item) => ({
        questionId: Number(item.questionId),
        answer: String(item.answer ?? '').trim(),
      })),
      answeredBy: 'User',
      actor: 'user',
    });

    await this.app.automationService.handleQuestionsAnswered(input.taskId.trim());
    return await this.getStatus(workspaceName);
  }

  public async applyFromTask(
    workspaceName: string,
    taskId?: string,
  ): Promise<{ roadmap: PyramidRoadmap; status: PyramidGenerationStatus }> {
    let targetId = taskId?.trim();
    if (!targetId) {
      const tasks = await this.app.taskService.listTasks({ tag: PYRAMID_GENERATION_TAG });
      const latest = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      targetId = latest?.id;
    }
    if (!targetId) {
      throw new TrackerError('ROADMAP_NOT_FOUND', 'Задача построения пирамиды не найдена.');
    }

    const card = await this.app.taskService.getTaskCard(targetId);
    const spec = parsePyramidSpec(card.plan?.content ?? '');
    if (!spec) {
      throw new TrackerError(
        'VALIDATION_FAILED',
        `В плане задачи ${card.id} нет валидного JSON архитектурной пирамиды.`,
      );
    }

    const pyramidService = new PyramidService(this.app.db);
    const roadmap = await pyramidService.replacePyramid(workspaceName, spec);
    await this.markTaskDoneSafely(card.id, roadmap.layers.length, roadmap.stats.totalBlocks);

    return {
      roadmap,
      status: await this.getStatus(workspaceName),
    };
  }

  private async markTaskDoneSafely(taskId: string, layersCount: number, blocksCount: number): Promise<void> {
    await this.app.taskService.addComment({
      id: taskId,
      text: `Архитектурная пирамида применена: слоёв — ${layersCount}, блоков — ${blocksCount}.`,
      kind: 'note',
      actor: 'agent',
    });
    const current = await this.app.taskService.getTaskCard(taskId);
    if (current.status === TaskStatus.Done) return;
    try {
      await this.app.taskService.setStatus({ id: taskId, status: TaskStatus.Done, actor: 'user' });
    } catch {
      // Если переход напрямую недопустим, не ломаем применение пирамиды.
    }
  }
}
