import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { AgentRun } from '../../../../shared/automation/contracts.js';
import type { CheckExecution } from '../../../../shared/automation/improvement-metrics.js';
import { projectCommand } from '../../../../shared/automation/project.js';
import type { ExecutableWorkflowNode, WorkflowNodeReceipt } from '../../../../shared/automation/workflow-execution.js';
import { WorkflowEdgeTrigger, WorkflowNodeKind } from '../../../../shared/automation/workflow-graph.js';
import { assertProjectCheckScripts, readProjectPackageManager } from '../package-manager.js';
import { checkBelongsToRun } from '../check-evidence.js';
import { bindProjectMcp, projectMcpTransport } from '../runners/mcp-transport.js';
import { CompactProgress } from '../../../../shared/automation/compact-progress.js';
import { ProcessExecutionError, type ProcessExecutor } from '../runners/process-executor.js';
import { TaskEnvironment } from '../runners/task-environment.js';
import { WorkflowActionRunner } from '../workflow-action-runner.js';

export async function executeWorkflowNode(
  executor: ProcessExecutor,
  node: ExecutableWorkflowNode,
  run: AgentRun,
  context: { cwd: string; branch: string; sha: string; signal: AbortSignal; vars: Record<string, string>; verifiedChecks?: CheckExecution[] },
): Promise<WorkflowNodeReceipt> {
  const { cwd, branch, sha, signal, vars } = context;
  const env = TaskEnvironment.create();
  signal.throwIfAborted();

  if (node.kind === WorkflowNodeKind.Action) {
    const result = await WorkflowActionRunner.execute(node, {
      cwd, env, signal, vars, task: { id: run.taskId },
      run: { id: run.id, branch, commitSha: sha },
      invokeMcp: async (name, tool, args) => {
        const server = run.settings.mcpServers?.find(candidate => candidate.name === name);
        if (!server) throw new Error('Project MCP server is not configured.');
        const client = new Client({ name: 'sat-workflow', version: '1.0.0' });
        const timeout = Math.max(1, Math.min(300, node.config?.timeoutSec ?? 30)) * 1000;
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
        try {
          await client.connect(projectMcpTransport(bindProjectMcp(server, cwd), cwd), { signal: requestSignal });
          const response = await client.callTool({ name: tool, arguments: args }, undefined, { signal: requestSignal });
          if (response.isError) throw new Error('Project MCP tool returned an error.');
          return response;
        } finally {
          await client.close();
        }
      },
    });
    signal.throwIfAborted();
    return { nodeId: node.id, trigger: result.trigger, summary: result.summary };
  }

  const commands = node.commands?.length ? node.commands
    : node.checkIndices?.length ? node.checkIndices.map(index => run.settings.checks[index]).filter(command => command !== undefined)
      : run.settings.checks;
  const checkEvidence: NonNullable<WorkflowNodeReceipt['checkEvidence']> = { sha, commands: [] };
  let commandLabel = node.label;
  try {
    await assertProjectCheckScripts(cwd, commands);
    const project = await readProjectPackageManager(cwd);
    for (const configured of commands) {
      const command = projectCommand(configured, project);
      commandLabel = CompactProgress.command(command.command, command.args);
      const verified = node.baselineCheckId && commands.length === 1 && context.verifiedChecks?.some(check =>
        check.sha === sha && check.phase === 'stage' && checkBelongsToRun(check, run)
        && check.command === configured.command && JSON.stringify(check.args) === JSON.stringify(configured.args)
        && check.outcome.kind === 'exit' && check.outcome.code === 0);
      try {
        if (!verified) await executor.run({ ...command, cwd, env, signal, compactProgress: true });
        checkEvidence.commands.push({ label: commandLabel, exitCode: 0 });
      } catch (error) {
        checkEvidence.commands.push({ label: commandLabel, exitCode: error instanceof ProcessExecutionError ? error.exitCode : null });
        throw error;
      }
    }
    return { nodeId: node.id, trigger: WorkflowEdgeTrigger.Pass, checkEvidence, summary: `${node.label} · выполнено проверок ${commands.length}` };
  } catch (error) {
    signal.throwIfAborted();
    return { nodeId: node.id, trigger: WorkflowEdgeTrigger.CheckFailed,
      checkEvidence, summary: `${commandLabel} · ${error instanceof Error ? error.message : String(error)}` };
  }
}
