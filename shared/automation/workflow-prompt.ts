import type { AgentRun, CheckCommand } from './contracts.js';
import type { ProjectMcp } from './project-mcp.js';
import { AgentPlaybooks } from './agent-playbooks.js';
import { WorkflowEngine } from './workflow-engine.js';
import {
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  type AgentWorkflowNode,
  type CheckWorkflowNode,
  type WorkflowContextInput,
} from './workflow-graph.js';

export interface ResolvedWorkflowNodeContext {
  nodeId: string;
  label: string;
  accessMode: 'read-only' | 'test-write' | 'write';
  nodeInstructions?: string;
  playbookSteps: { id: string; label: string; description?: string }[];
  mcpServers?: string[];
  skillIds?: string[];
  contextInputs?: WorkflowContextInput[];
  maxToolCalls?: number;
  checkCommands?: CheckCommand[];
}

/**
 * Extracts node-level instructions, micro-graph playbook steps, MCP/skill filters,
 * tool call limits and downstream check commands from WorkflowGraph for PipelineWorker.
 */
export class WorkflowNodeContext {
  public static resolveForStage(run: AgentRun): ResolvedWorkflowNodeContext | undefined {
    const graph = WorkflowEngine.resolveGraph(run.settings);
    const activeId = run.workflowState?.activeNodeId;
    const stageId = `stage-${run.stage + 1}`;
    const profileId = run.settings.pipeline[run.stage];

    const findAgent = (id: string | null | undefined): AgentWorkflowNode | undefined => {
      if (!id) return undefined;
      const node = graph.nodes.find(n => n.id === id);
      return node?.kind === WorkflowNodeKind.Agent ? node : undefined;
    };

    const node = findAgent(activeId)
      ?? findAgent(stageId)
      ?? (profileId ? graph.nodes.find((n): n is AgentWorkflowNode => n.kind === WorkflowNodeKind.Agent && n.profileId === profileId) : undefined);

    if (!node) return undefined;

    const subGraph = node.subGraph ?? AgentPlaybooks.defaultForRole(node.role, node.profileId);
    const playbookSteps = subGraph.nodes.map(step => ({
      id: step.id,
      label: step.label,
      ...(step.description?.trim() ? { description: step.description.trim() } : {}),
    }));

    // Check if there is a downstream CheckWorkflowNode with explicit node-level commands
    const passEdge = graph.edges.find(e => e.from === node.id && e.on === WorkflowEdgeTrigger.Pass);
    const nextNode = passEdge ? graph.nodes.find(n => n.id === passEdge.to) : undefined;
    const checkNode = nextNode?.kind === WorkflowNodeKind.Check ? (nextNode as CheckWorkflowNode) : undefined;
    const checkCommands = checkNode?.commands?.length ? checkNode.commands : undefined;

    return {
      nodeId: node.id,
      label: node.label,
      accessMode: node.accessMode,
      ...(node.description?.trim() ? { nodeInstructions: node.description.trim() } : {}),
      playbookSteps,
      ...(node.mcpServers?.length ? { mcpServers: [...node.mcpServers] } : {}),
      ...(node.skillIds?.length ? { skillIds: [...node.skillIds] } : {}),
      ...(node.contextInputs?.length ? { contextInputs: [...node.contextInputs] } : {}),
      ...(node.maxToolCalls !== undefined ? { maxToolCalls: node.maxToolCalls } : {}),
      ...(checkCommands ? { checkCommands } : {}),
    };
  }

  public static filterMcp(
    configured: ProjectMcp[] | undefined,
    allowedNames: string[] | undefined,
  ): ProjectMcp[] | undefined {
    if (!configured?.length) return configured;
    if (!allowedNames?.length) return configured;
    const allow = new Set(allowedNames.map(n => n.toLowerCase()));
    return configured.filter(server => allow.has(server.name.toLowerCase()));
  }

  public static formatPromptSection(ctx: ResolvedWorkflowNodeContext | undefined): string {
    if (!ctx) return '';
    const lines: string[] = [];
    if (ctx.accessMode === 'read-only') {
      lines.push(
        `STRICT ACCESS MODE (node «${ctx.label}»): READ-ONLY. You MUST NOT create, modify, delete, or format any repository files or run git commit/write commands. Any modification to the worktree will immediately fail this stage. Deliver mockups, UI specifications, plans, or review findings strictly through your JSON verdict (plan/summary/screenshots) or external design tools (e.g. Penpot MCP).`,
      );
    } else if (ctx.accessMode === 'test-write') {
      lines.push(
        `RESTRICTED ACCESS MODE (node «${ctx.label}»): TEST_WRITABLE. You may ONLY create or edit test files matching **/*.spec.ts, **/*.test.ts, or e2e/**. Modifying any non-test file is forbidden and will be automatically rejected and rolled back by the worker.`,
      );
    } else {
      lines.push(`ACCESS MODE (node «${ctx.label}»): WRITE (allowed to edit repository source files in the worktree).`);
    }
    if (ctx.contextInputs?.length) {
      const labels: Record<WorkflowContextInput, string> = {
        description: 'Task description & acceptance criteria',
        plan: 'Implementation plan',
        attachments: 'Task attachments & reference files',
        screenshots: 'Task screenshots & visual artifacts',
        design_mockup: 'Design mockup / Penpot preview & UI spec',
        comments: 'Task comments & discussion',
        questions: 'Answered user questions',
        relations: 'Related tasks (parent/subtasks/blockers)',
        git_diff: 'Current branch git diff',
      };
      const picked = ctx.contextInputs.map(k => labels[k] ?? k).join(', ');
      lines.push(`Primary task-card inputs configured for this node: ${picked}. Prioritize these artifacts over broad codebase exploration.`);
    }
    if (ctx.nodeInstructions) {
      lines.push(`PRIMARY NODE OBJECTIVE for «${ctx.label}» (overrides generic role defaults where narrower):\n${ctx.nodeInstructions}`);
    }
    if (ctx.playbookSteps.length) {
      const steps = ctx.playbookSteps
        .map((step, i) => `${i + 1}. ${step.label}${step.description ? ` — ${step.description}` : ''}`)
        .join('\n');
      lines.push(`Internal agent playbook steps (follow in order and report progress via checkpoint):\n${steps}`);
    }
    return lines.length ? `\n${lines.join('\n\n')}\n` : '';
  }
}
