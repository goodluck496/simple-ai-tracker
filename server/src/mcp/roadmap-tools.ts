import type { ReplacePyramidInput } from '../../../shared/roadmap-pyramid.js';
import type { AppContainer } from '../bootstrap/container.js';
import { PyramidService } from '../services/pyramid-service.js';
import { json, type Args, type McpTextResult, type McpToolDefinition } from './tool-values.js';

export function roadmapToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: 'tracker_get_roadmap_pyramid',
      description: 'Получить архитектурную пирамиду роадмапа текущего пространства (слои, блоки, зависимости, прогресс).',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'tracker_set_roadmap_pyramid',
      description:
        'Построить или полностью обновить архитектурную пирамиду роадмапа текущего пространства (от фундамента level=1 к целевой вершине).',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Название пирамиды проекта.' },
          vision: { type: 'string', description: 'Целевое видение продукта (1–2 предложения).' },
          layers: {
            type: 'array',
            description: 'Слои пирамиды от фундамента (level: 1) к вершине.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                level: { type: 'number' },
                title: { type: 'string' },
                subtitle: { type: 'string' },
                color: { type: 'string' },
                blocks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      title: { type: 'string' },
                      description: { type: 'string' },
                      manualStatus: { type: 'string', enum: ['planned', 'in_progress', 'done'] },
                      tags: { type: 'array', items: { type: 'string' } },
                      dependsOn: { type: 'array', items: { type: 'string' } },
                      taskIds: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['title'],
                  },
                },
              },
              required: ['level', 'title', 'blocks'],
            },
          },
        },
        required: ['title', 'layers'],
      },
    },
  ];
}

export async function dispatchRoadmapTool(
  app: AppContainer,
  name: string,
  args: Args,
  workspace: string,
): Promise<McpTextResult | null> {
  if (name === 'tracker_get_roadmap_pyramid') {
    const service = new PyramidService(app.db);
    return json(await service.getRoadmap(workspace));
  }
  if (name === 'tracker_set_roadmap_pyramid') {
    const service = new PyramidService(app.db);
    const input: ReplacePyramidInput = {
      title: typeof args.title === 'string' ? args.title : '',
      vision: typeof args.vision === 'string' ? args.vision : '',
      layers: Array.isArray(args.layers) ? (args.layers as ReplacePyramidInput['layers']) : [],
    };
    return json(await service.replacePyramid(workspace, input));
  }
  return null;
}
