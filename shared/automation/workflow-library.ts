import type { AutomationSettings } from './contracts.js';
import {
  WORKFLOW_GRAPH_LIMITS,
  WORKFLOW_LIBRARY_LIMITS,
  type SavedWorkflowGraph,
  type WorkflowGraph,
} from './workflow-graph.js';
import { WorkflowGraphValidator } from './workflow-validator.js';

/**
 * Named graph library kept in project settings. Every method returns a new settings object:
 * the live `workflowGraph` is never touched, applying a saved graph is a separate UI action.
 */
export class WorkflowLibrary {
  public static list(settings: AutomationSettings): SavedWorkflowGraph[] {
    return settings.workflowGraphs ?? [];
  }

  public static entry(settings: AutomationSettings, id: string): SavedWorkflowGraph | undefined {
    return WorkflowLibrary.list(settings).find(graph => graph.id === id);
  }

  /** Adds a copy of `graph` under `name`; the caller keeps editing its own draft. */
  public static save(settings: AutomationSettings, name: string, graph: WorkflowGraph,
    options: { id?: string; now?: string } = {}): AutomationSettings {
    const cleanName = WorkflowLibrary.checkName(settings, name);
    const entry: SavedWorkflowGraph = {
      id: WorkflowLibrary.checkId(options.id ?? `graph-${crypto.randomUUID()}`),
      name: cleanName,
      savedAt: options.now ?? new Date().toISOString(),
      graph: WorkflowLibrary.checkGraph(graph),
    };
    const list = WorkflowLibrary.list(settings);
    if (list.length >= WORKFLOW_LIBRARY_LIMITS.maxGraphs) {
      throw new Error(`В библиотеке уже ${WORKFLOW_LIBRARY_LIMITS.maxGraphs} графов — удалите ненужный, чтобы сохранить новый.`);
    }
    return { ...settings, workflowGraphs: [...list, entry] };
  }

  public static duplicate(settings: AutomationSettings, id: string, name: string,
    options: { id?: string; now?: string } = {}): AutomationSettings {
    const source = WorkflowLibrary.checkEntry(settings, id);
    return WorkflowLibrary.save(settings, name, source.graph, options);
  }

  public static rename(settings: AutomationSettings, id: string, name: string): AutomationSettings {
    const source = WorkflowLibrary.checkEntry(settings, id);
    const cleanName = WorkflowLibrary.checkName(settings, name, id);
    return {
      ...settings,
      workflowGraphs: WorkflowLibrary.list(settings)
        .map(entry => (entry.id === source.id ? { ...entry, name: cleanName } : entry)),
    };
  }

  public static remove(settings: AutomationSettings, id: string): AutomationSettings {
    const source = WorkflowLibrary.checkEntry(settings, id);
    const rest = WorkflowLibrary.list(settings).filter(entry => entry.id !== source.id);
    return { ...settings, workflowGraphs: rest };
  }

  /** Graph body of a saved entry, validated and sanitized; throws when the stored graph is unusable. */
  public static graphOf(settings: AutomationSettings, id: string): WorkflowGraph {
    return WorkflowLibrary.checkGraph(WorkflowLibrary.checkEntry(settings, id).graph);
  }

  private static checkEntry(settings: AutomationSettings, id: string): SavedWorkflowGraph {
    const entry = WorkflowLibrary.entry(settings, id);
    if (!entry) throw new Error('Сохранённый граф не найден — обновите список.');
    return entry;
  }

  private static checkName(settings: AutomationSettings, name: string, exceptId?: string): string {
    const value = name.trim().replace(/\s+/g, ' ');
    if (!value) throw new Error('Укажите название графа.');
    if (value.length > WORKFLOW_LIBRARY_LIMITS.maxNameLength) {
      throw new Error(`Название графа должно быть не длиннее ${WORKFLOW_LIBRARY_LIMITS.maxNameLength} символов.`);
    }
    const taken = WorkflowLibrary.list(settings)
      .some(entry => entry.id !== exceptId && entry.name.toLowerCase() === value.toLowerCase());
    if (taken) throw new Error(`Граф с названием «${value}» уже есть в библиотеке.`);
    return value;
  }

  private static checkId(id: string): string {
    const value = id.trim();
    if (!value || value.length > WORKFLOW_LIBRARY_LIMITS.maxIdLength || !WORKFLOW_GRAPH_LIMITS.idPattern.test(value)) {
      throw new Error('Некорректный идентификатор графа в библиотеке.');
    }
    return value;
  }

  private static checkGraph(graph: WorkflowGraph): WorkflowGraph {
    if (!graph || typeof graph !== 'object') throw new Error('Граф не передан.');
    const clean = WorkflowGraphValidator.sanitize(graph);
    const errors = WorkflowGraphValidator.validate(clean).filter(issue => issue.severity === 'error');
    if (errors.length) throw new Error(errors[0].message);
    return clean;
  }
}
