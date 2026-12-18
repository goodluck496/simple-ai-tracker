import type { AgentThread } from './contracts.js';
import type { StageNote } from './stage-note.js';

export interface AgentContextInput {
  codeMap?: import('./code-map.js').CodeMap;
  contextPack?: import('./context-pack.js').ContextPack;
  prompt: string;
  mode: 'session' | 'history' | 'fresh' | 'blind';
  turns?: AgentThread['turns'];
  images: number;
  promptChars: number;
}

export interface ImplementationReport {
  codeMap?: import('./code-map.js').CodeMap;
  node: string;
  runId: string;
  at: string;
  sha: string;
  verdict: string;
  summary: string;
  plan?: string;
  note?: StageNote;
  files: string[];
  checks: string[];
  screenshots: string[];
  completed: string[];
  writer: boolean;
}

export interface AgentContextSnapshot extends AgentContextInput {
  memory: string;
  instruction: string;
  omitted: number;
  report?: ImplementationReport;
  note?: StageNote;
}

export const MEMORY_FILE = '.sat/memory.md';
export const PROMPT_PREVIEW_LIMIT = 96000;
