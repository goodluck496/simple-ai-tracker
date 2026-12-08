import {
  AgentRole,
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AgentProfile,
  type AutomationSettings,
} from '../contracts.js';
import {
  WorkflowNodeKind,
  type AgentWorkflowNode,
  type WorkflowGraph,
} from '../workflow-graph.js';

export const STEP_X = 340;
export const ROW_Y = 230;
export const BASE_Y = 90;
export const MAX_PER_ROW = 3;

export function gridPos(slot: number): { x: number; y: number } {
  const row = Math.floor(slot / MAX_PER_ROW);
  const col = slot % MAX_PER_ROW;
  const visualCol = row % 2 === 0 ? col : (MAX_PER_ROW - 1 - col);
  return { x: 70 + visualCol * STEP_X, y: BASE_Y + row * ROW_Y };
}

export interface WorkflowPresetDescriptor {
  id: string;
  name: string;
  description: string;
  build(settings: Pick<AutomationSettings, 'agents' | 'checks' | 'maxRevisions'>): WorkflowGraph;
}

export function findProfile(agents: AgentProfile[], ...roles: AgentRole[]): AgentProfile | undefined {
  for (const role of roles) {
    const match = agents.find(agent => agent.role === role);
    if (match) return match;
  }
  return agents[0];
}

export function agentNode(
  id: string,
  profile: AgentProfile | undefined,
  fallbackRole: AgentRole,
  fallbackLabel: string,
  x: number,
  y: number,
): AgentWorkflowNode {
  const role = profile?.role ?? fallbackRole;
  return {
    id,
    kind: WorkflowNodeKind.Agent,
    label: profile?.name?.trim() || fallbackLabel,
    profileId: profile?.id ?? fallbackRole,
    role,
    accessMode: WRITABLE_AGENT_ROLES.includes(role)
      ? 'write'
      : TEST_WRITABLE_AGENT_ROLES.includes(role)
        ? 'test-write'
        : 'read-only',
    position: { x, y },
  };
}
