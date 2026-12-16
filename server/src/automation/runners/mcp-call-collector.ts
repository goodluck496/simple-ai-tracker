import type { McpCallRecord } from '../../../../shared/automation/contracts.js';

const MAX_RECORDS_PER_STAGE = 500;

/**
 * Collects MCP tool call telemetry from JSONL streams emitted by native harnesses
 * (Codex, Antigravity, OpenCode, DeepSeek Harness) as well as direct ModelApi calls.
 */
export class McpCallCollector {
  private readonly items: McpCallRecord[] = [];
  private remainder = '';

  public get records(): McpCallRecord[] {
    return this.items;
  }

  public add(record: McpCallRecord): void {
    if (this.items.length >= MAX_RECORDS_PER_STAGE) return;
    const serverName = record.serverName.trim();
    const toolName = record.toolName.trim();
    if (!serverName || !toolName) return;
    this.items.push({
      serverName,
      toolName,
      ok: record.ok,
      ...(typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
        ? { durationMs: Math.max(0, Math.round(record.durationMs)) }
        : {}),
    });
  }

  public pushChunk(chunk: string): void {
    const combined = this.remainder + chunk;
    const lines = combined.split(/\r?\n/);
    this.remainder = lines.pop() ?? '';
    for (const line of lines) this.pushLine(line);
  }

  public flush(): void {
    if (this.remainder.trim()) this.pushLine(this.remainder);
    this.remainder = '';
  }

  public pushLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    this.pushEvent(parsed);
  }

  public pushEvent(event: unknown): void {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const e = event as Record<string, unknown>;

    // 1. Codex: { type: 'item.completed', item: { type: 'mcp_tool_call', server, tool, status } }
    if (e.type === 'item.completed' && e.item && typeof e.item === 'object') {
      const item = e.item as Record<string, unknown>;
      if (item.type === 'mcp_tool_call' && typeof item.server === 'string' && typeof item.tool === 'string') {
        const status = typeof item.status === 'string' ? item.status.toLowerCase() : 'completed';
        this.add({
          serverName: item.server,
          toolName: item.tool,
          ok: status !== 'failed' && status !== 'error',
          durationMs: typeof item.duration_ms === 'number' ? item.duration_ms : undefined,
        });
        return;
      }
    }

    // 2. Antigravity: { parameters: { ServerName, ToolName }, status? } or nested event.parameters
    const params = (e.parameters && typeof e.parameters === 'object' ? e.parameters : undefined) as Record<string, unknown> | undefined;
    if (params && typeof params.ServerName === 'string' && typeof params.ToolName === 'string') {
      const status = typeof e.status === 'string' ? e.status.toLowerCase() : 'ok';
      this.add({
        serverName: params.ServerName,
        toolName: params.ToolName,
        ok: status !== 'error' && status !== 'failed',
      });
      return;
    }

    // 3. OpenCode / DeepSeek Harness: { type: 'tool_use', part: { tool: 'mcp__server__tool' | 'server/tool', state: { status } } }
    if (e.type === 'tool_use' && e.part && typeof e.part === 'object') {
      const part = e.part as Record<string, unknown>;
      const tool = typeof part.tool === 'string' ? part.tool : '';
      const state = (part.state && typeof part.state === 'object' ? part.state : {}) as Record<string, unknown>;
      const status = typeof state.status === 'string' ? state.status.toLowerCase() : 'completed';
      if (status === 'pending' || status === 'running') return;
      const mcpMatch = /^mcp__([\w.-]+?)__(.+)$/.exec(tool) ?? /^([a-zA-Z][\w-]*)\/([a-zA-Z][\w.-]*)$/.exec(tool);
      if (mcpMatch) {
        this.add({
          serverName: mcpMatch[1],
          toolName: mcpMatch[2],
          ok: status !== 'error' && status !== 'failed',
        });
      }
    }
  }
}
