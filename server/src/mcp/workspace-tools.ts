import type { AppContainer } from '../bootstrap/container.js';
import { json, text, type McpTextResult, type McpToolDefinition } from './tool-values.js';

export function workspaceToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: 'tracker_list_workspaces',
      description: 'List project workspaces and the workspace pinned to this MCP session.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'tracker_get_instructions',
      description:
        'Возвращает обязательную инструкцию по работе с трекером (порядок работы 1–9, запрет grep/файлов, правила уточнений). Вызывай, если потерял контекст или сомневаешься в регламенте.',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}

export function dispatchWorkspaceTool(app: AppContainer, name: string, workspace: string): McpTextResult | undefined {
  if (name === 'tracker_list_workspaces') {
    return json({ workspaces: app.workspaceManager.list(), current: workspace });
  }
  if (name === 'tracker_get_instructions') {
    return text(app.instructionsService.get());
  }
  return undefined;
}
