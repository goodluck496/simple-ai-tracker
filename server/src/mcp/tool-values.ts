import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { TrackerError } from '../core/errors.js';

export interface McpToolDefinition {
  readonly annotations?: { readOnlyHint: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: 'object';
    readonly properties: Record<string, unknown>;
    readonly required?: readonly string[];
  };
}

export interface McpTextResult extends CallToolResult {}

export type Args = Record<string, unknown>;

export function text(value: string, isError = false): McpTextResult {
  return isError ? { content: [{ type: 'text', text: value }], isError: true } : { content: [{ type: 'text', text: value }] };
}

export function json(value: unknown): McpTextResult {
  return text(JSON.stringify(value, null, 2));
}

export function asString(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function asStringArray(args: Args, key: string): string[] {
  const value = args[key];
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry)).filter((entry) => entry.trim().length > 0);
}

export function asBoolean(args: Args, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function asNumber(args: Args, key: string): number | undefined {
  const value = args[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

export function requireString(args: Args, key: string): string {
  const value = asString(args, key);
  if (!value) throw new TrackerError('VALIDATION_FAILED', `Параметр "${key}" обязателен.`);
  return value;
}

/** Компактное представление списка задач (экономия контекста LLM). */
export function compactList(
  summaries: readonly {
    id: string;
    title: string;
    type: string;
    status: string;
    parentId: string | null;
    tags: readonly { name: string }[];
    openQuestionsCount: number;
    hasPlan: boolean;
    currentPlanVersion: number | null;
    requiresManualTest: boolean;
  }[],
): unknown {
  return summaries.map((summary) => ({
    id: summary.id,
    title: summary.title,
    type: summary.type,
    status: summary.status,
    parentId: summary.parentId,
    tags: summary.tags.map((tag) => tag.name),
    openQuestions: summary.openQuestionsCount,
    plan: summary.hasPlan ? `v${summary.currentPlanVersion}` : null,
    manualTest: summary.requiresManualTest,
  }));
}
