import type { AgentRun } from './contracts.js';

export interface DecisionFileItem {
  path: string;
  added: number;
  removed: number;
  category: 'contract' | 'route' | 'logic' | 'test' | 'style' | 'mechanics';
}

export interface DecisionCheckEvidence {
  command: string;
  exitCode: number | null;
  commitSha?: string;
  passed: boolean;
}

export interface DecisionDiffReport {
  runId: string;
  taskId: string;
  generatedAt: string;
  commitSha: string | null;
  diffAvailable: boolean;
  /** Layer 1: Contracts, public interfaces, routes, core business logic & assumptions. */
  layer1Decisions: {
    contractsAndRoutes: DecisionFileItem[];
    logicFiles: DecisionFileItem[];
    assumptions: string[];
    totalChangedLines: number;
  };
  /** Layer 2: Behavioral evidence — checks, missing check flags, manual verification items. */
  layer2Evidence: {
    checks: DecisionCheckEvidence[];
    missingChecks: boolean;
    manualItems: string[];
  };
  /** Layer 3: Tests, styles, lockfiles, boilerplate (collapsed when checks are green). */
  layer3Mechanics: {
    files: DecisionFileItem[];
    collapsedByDefault: boolean;
  };
}

function classifyFile(filePath: string): DecisionFileItem['category'] {
  const norm = filePath.replace(/\\/g, '/');
  if (/(^|\/)(shared\/|migrations\/|.*contracts\.ts$|.*schema\.ts$)/i.test(norm)) return 'contract';
  if (/(^|\/)(routes\/|mcp\/|.*routes\.ts$|.*tools\.ts$)/i.test(norm)) return 'route';
  if (/\.(spec|test)\.[jt]sx?$/i.test(norm)) return 'test';
  if (/\.(scss|css|less)$/i.test(norm)) return 'style';
  if (/(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.snap$)/i.test(norm)) return 'mechanics';
  return 'logic';
}

export function parseUnifiedDiffStats(diffText: string): DecisionFileItem[] {
  if (!diffText.trim()) return [];
  const items: DecisionFileItem[] = [];
  let current: DecisionFileItem | null = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      if (current) items.push(current);
      const match = / b\/(.+)$/.exec(line);
      const filePath = match ? match[1].trim() : 'unknown';
      current = { path: filePath, added: 0, removed: 0, category: classifyFile(filePath) };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) current.added++;
    else if (line.startsWith('-') && !line.startsWith('---')) current.removed++;
  }
  if (current) items.push(current);
  return items;
}

export function buildDecisionDiff(input: {
  run: AgentRun;
  diffText?: string;
  requiresManualTest?: boolean;
  now?: string;
}): DecisionDiffReport {
  const { run, diffText = '', requiresManualTest = false } = input;
  const generatedAt = input.now ?? new Date().toISOString();
  const parsedFiles = parseUnifiedDiffStats(diffText);

  const contractsAndRoutes = parsedFiles.filter(f => f.category === 'contract' || f.category === 'route');
  const logicFiles = parsedFiles.filter(f => f.category === 'logic');
  const mechanicsFiles = parsedFiles.filter(f => f.category === 'test' || f.category === 'style' || f.category === 'mechanics');

  const totalChangedLines = [...contractsAndRoutes, ...logicFiles].reduce((sum, f) => sum + f.added + f.removed, 0);

  // Extract check evidence from workflow node trace if present
  const checks: DecisionCheckEvidence[] = [];
  const trace = run.workflowState?.trace ?? [];
  for (const entry of trace) {
    const evidence = (entry as unknown as { checkEvidence?: { command?: string; args?: string[]; exitCode?: number | null; commitSha?: string }[] }).checkEvidence;
    if (Array.isArray(evidence)) {
      for (const item of evidence) {
        const cmd = [item.command, ...(item.args ?? [])].filter(Boolean).join(' ').trim() || 'check';
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
        checks.push({
          command: cmd,
          exitCode,
          commitSha: item.commitSha,
          passed: exitCode === 0,
        });
      }
    }
  }

  const hasPassedCheck = checks.some(c => c.passed);
  const allChecksPassed = checks.length > 0 && checks.every(c => c.passed);
  const missingChecks = !hasPassedCheck;

  const manualItems: string[] = [];
  if (requiresManualTest) {
    manualItems.push('Карточка помечена как требующая ручной проверки (requiresManualTest).');
  }
  if (missingChecks) {
    manualItems.push('Нет подтверждённого зелёного результата автоматических проверок (Check) для текущего запуска.');
  }

  const assumptions: string[] = [];
  if (run.summary && /допущени|assumption/i.test(run.summary)) {
    assumptions.push(run.summary);
  }

  return {
    runId: run.id,
    taskId: run.taskId,
    generatedAt,
    commitSha: run.commitSha ?? null,
    diffAvailable: diffText.trim().length > 0,
    layer1Decisions: {
      contractsAndRoutes,
      logicFiles,
      assumptions,
      totalChangedLines,
    },
    layer2Evidence: {
      checks,
      missingChecks,
      manualItems,
    },
    layer3Mechanics: {
      files: mechanicsFiles,
      collapsedByDefault: allChecksPassed,
    },
  };
}
