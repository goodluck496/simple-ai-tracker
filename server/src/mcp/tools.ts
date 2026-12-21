import { AUTOMATION_TOOL_PREFIX } from '../../../shared/automation/protocol.js';
import { AGENT_TRACKER_READ_TOOLS } from '../../../shared/automation/tracker-access.js';
import type { AppContainer } from '../bootstrap/container.js';
import { isTrackerError } from '../core/errors.js';
import { automationToolDefinitions, dispatchAutomationTool } from './automation-tools.js';
import { dispatchKnowledgeTool, knowledgeToolDefinitions } from './knowledge-tools.js';
import { dispatchTaskDiscussionTool, taskDiscussionToolDefinitions } from './task-discussion-tools.js';
import { dispatchTaskTool, taskCoreToolDefinitions, taskMetaToolDefinitions } from './task-tools.js';
import { asString, text, type Args, type McpTextResult, type McpToolDefinition } from './tool-values.js';
import { dispatchWorkspaceTool, workspaceToolDefinitions } from './workspace-tools.js';
import { dispatchRoadmapTool, roadmapToolDefinitions } from './roadmap-tools.js';

export type { McpTextResult, McpToolDefinition };

/**
 * MCP-инструменты Simple AI Tracker.
 * Все чтения и записи карточек идут через доменный TaskService — транспорт
 * не содержит правил жизненного цикла.
 */
export class TrackerToolRegistry {
  private readonly workspace: string;

  public constructor(private readonly app: AppContainer) {
    this.workspace = process.env.SAT_WORKSPACE ?? 'default';
  }

  public definitions(): McpToolDefinition[] {
    return [
      ...automationToolDefinitions(),
      ...workspaceToolDefinitions(),
      ...knowledgeToolDefinitions(),
      ...roadmapToolDefinitions(),
      ...taskCoreToolDefinitions(),
      ...taskDiscussionToolDefinitions(),
      ...taskMetaToolDefinitions(),
    ].map((definition) => ({
      ...definition,
      annotations: (AGENT_TRACKER_READ_TOOLS as readonly string[]).includes(definition.name)
        ? { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
        : { readOnlyHint: false },
      inputSchema: {
        ...definition.inputSchema,
        properties: {
          ...definition.inputSchema.properties,
          workspace: { type: 'string', description: 'Explicit project workspace. Defaults to SAT_WORKSPACE or default.' },
        },
      },
    })) as McpToolDefinition[];
  }

  public async call(name: string, args: Args): Promise<McpTextResult> {
    try {
      if (name === 'tracker_list_workspaces') {
        return dispatchWorkspaceTool(this.app, name, this.workspace)!;
      }
      const target = asString(args, 'workspace') ?? this.workspace;
      return await this.app.workspaceManager.within(target, async () => await this.dispatch(name, args, target));
    } catch (error) {
      if (isTrackerError(error)) {
        return text(`Ошибка (${error.code}): ${error.message}`, true);
      }
      return text(`Внутренняя ошибка: ${error instanceof Error ? error.message : String(error)}`, true);
    }
  }

  private async dispatch(name: string, args: Args, workspace = this.workspace): Promise<McpTextResult | Promise<McpTextResult>> {
    if (name.startsWith(AUTOMATION_TOOL_PREFIX)) {
      const result = await dispatchAutomationTool(this.app, name, args);
      if (result) return result;
    }
    return (
      dispatchWorkspaceTool(this.app, name, this.workspace)
      ?? dispatchKnowledgeTool(this.app, name, args, workspace)
      ?? (await dispatchRoadmapTool(this.app, name, args, workspace))
      ?? (await dispatchTaskTool(this.app, name, args))
      ?? (await dispatchTaskDiscussionTool(this.app, name, args))
      ?? text(`Неизвестный инструмент: ${name}`, true)
    );
  }
}
