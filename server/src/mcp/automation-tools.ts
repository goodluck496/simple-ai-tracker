import { BATCH_TASK_LIMIT } from '../../../shared/automation/batch.js';
import type { AgentOutcome, SaboteurRunState } from '../../../shared/automation/contracts.js';
import type { StageAuditRecord } from '../../../shared/automation/improvement-metrics.js';
import type { ExecutionStatus, ProjectResult } from '../../../shared/automation/project.js';
import { AUTOMATION_TOOLS, AutomationTool } from '../../../shared/automation/protocol.js';
import type { RunPhase } from '../../../shared/automation/queue.js';
import type { WorkflowNodeReceipt } from '../../../shared/automation/workflow-execution.js';
import type { AppContainer } from '../bootstrap/container.js';
import { asBoolean, asString, json, requireString, type Args, type McpTextResult, type McpToolDefinition } from './tool-values.js';

export function automationToolDefinitions(): McpToolDefinition[] {
  return AUTOMATION_TOOLS.map((name): McpToolDefinition => ({
    name,
    description: `Automation ${name}. Operates only in the selected workspace. Worker mutations require an active leaseToken.`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }, taskId: { type: 'string' },
        taskIds: { type: 'array', items: { type: 'string' }, maxItems: BATCH_TASK_LIMIT },
        requestId: { type: 'string' }, workerId: { type: 'string' },
        leaseToken: { type: 'string' }, text: { type: 'string' }, branch: { type: 'string' }, commitSha: { type: 'string' },
        attemptId: { type: 'string' }, usage: { type: 'object', additionalProperties: true }, finished: { type: 'boolean' },
        settings: { type: 'object', additionalProperties: true }, outcome: { type: 'object', additionalProperties: true },
        result: { type: 'object', additionalProperties: true }, record: { type: 'object', additionalProperties: true }, error: { type: 'string' }, platform: { type: 'string' }, phase: { type: 'string' },
      },
    },
  }));
}

export async function dispatchAutomationTool(app: AppContainer, name: string, args: Args): Promise<McpTextResult | Promise<McpTextResult> | undefined> {
  const service = app.automationService;
  const id = () => requireString(args, 'id');
  const token = () => requireString(args, 'leaseToken');
  switch (name) {
    case AutomationTool.Configure: return json((await service.configure(args['settings'])));
    case AutomationTool.Settings: return json((await service.settings()));
    case AutomationTool.TaskTeam: return json((await service.taskTeam(requireString(args, 'taskId'), args['phase'] === 'reset' ? null : args['settings'])));
    case AutomationTool.HostStatus: return json((await service.projects.status()));
    case AutomationTool.WorkerStart: return json((await service.projects.enqueue({ action: 'start-worker', path: '' })));
    case AutomationTool.WorkerStop: return json((await service.projects.enqueue({ action: 'stop-worker', path: '' })));
    case AutomationTool.HostPoll:
      return json((await service.projects.poll(
        requireString(args, 'workerId'),
        asString(args, 'platform'),
        (args['result'] as { execution?: ExecutionStatus } | undefined)?.execution,
        (args['result'] as { mcpSecretPublicKey?: string } | undefined)?.mcpSecretPublicKey,
      )));
    case AutomationTool.HostComplete:
      await service.completeHost(id(), token(), args['result'] as ProjectResult | undefined, asString(args, 'error'));
      return json({ ok: true });
    case AutomationTool.ListRuns: return json((await service.list(asString(args, 'taskId'))));
    case AutomationTool.GetRun: return json((await service.detail(id())));
    case AutomationTool.History: return json((await service.queue(true, asString(args, 'taskId'))));
    case AutomationTool.Archive: await service.hide(id()); return json({ ok: true });
    case AutomationTool.Cleanup: return json((await service.cleanup(id(), (args['result'] as { discard?: boolean } | undefined)?.discard === true)));
    case AutomationTool.Delete: await service.deleteRun(id(), asBoolean(args, 'force')); return json({ ok: true });
    case AutomationTool.Enqueue: return service.enqueueWithPreflight(requireString(args, 'taskId'), args['settings'], false).then(json);
    case AutomationTool.EnqueueBatch: return service.enqueueBatchWithPreflight(args['taskIds'], args['settings'], args['requestId']).then(runs => json({ runs }));
    case AutomationTool.ExtendBudget: return json((await service.extendBudget(id(), args['settings'])));
    case AutomationTool.Claim: {
      const worker = requireString(args, 'workerId');
      const claimed = await service.claim(worker);
      if (!claimed && args.phase === 'wait' && app.db.waitForQueue) {
        return app.db.waitForQueue().then(async () => json((await service.claim(worker))));
      }
      return json(claimed);
    }
    case AutomationTool.Heartbeat: return json((await service.heartbeat(id(), token(), args['phase'] === 'recovery', args['phase'] === 'publish')));
    case AutomationTool.Progress: await service.progress(id(), token(), requireString(args, 'text'), asString(args, 'phase') as RunPhase | undefined); return json({ ok: true });
    case AutomationTool.BeginStage: return json((await service.beginWorkerStage(id(), token(), args['phase'] === 'resolver', args['result'] as import('../../../shared/automation/agent-context.js').AgentContextInput | undefined)));
    case AutomationTool.Checkout: await service.checkout(id(), token(), args['result']); return json({ ok: true });
    case AutomationTool.ReviewEvidence: return json((await service.reviewEvidence(id(), token())));
    case AutomationTool.StageSkills: return json((await service.stageSkills(id(), token())));
    case AutomationTool.StageAudit: await service.recordStageAudit(args['record'] as StageAuditRecord); return json({ ok: true });
    case AutomationTool.StageObserver: return json(await service.recordStageObserver(id(), token(), args['record']));
    case AutomationTool.Integration: await service.integration(id(), token(), args['result']); return json({ ok: true });
    case AutomationTool.CheckExecution: return json((await service.checkExecution(id(), token(), args['result'], args['phase'] === 'begin')));
    case AutomationTool.Usage: await service.usage(id(), token(), requireString(args, 'attemptId'), args['usage'], args['finished'] === true); return json({ ok: true });
    case AutomationTool.Checkpoint: return json((await service.checkpoint(id(), token(), requireString(args, 'attemptId'), args['result'])));
    case AutomationTool.CompleteWorkflowNode:
      return json((await service.completeWorkflowNode(id(), token(), requireString(args, 'branch'), requireString(args, 'commitSha'), args['result'])));
    case AutomationTool.CompleteStage: {
      const result = args['result'] as {
        screenshots?: unknown; checkFailed?: unknown; checkIds?: string[]; criterionImages?: unknown;
        workflowReceipts?: WorkflowNodeReceipt[];
        saboteur?: SaboteurRunState;
      } | undefined;
      const completion = [
        id(), token(), args['outcome'] as AgentOutcome, requireString(args, 'branch'), requireString(args, 'commitSha'),
        result?.screenshots, result?.checkFailed === true, result?.checkIds, result?.criterionImages,
      ] as const;
      return json(Array.isArray(result?.workflowReceipts)
        ? (await service.completeWorkerStage([...completion], result.workflowReceipts, result?.saboteur))
        : (await service.completeStage(...completion, undefined, result?.saboteur)));
    }
    case AutomationTool.Fail: await service.fail(id(), token(), requireString(args, 'text'), asString(args, 'error'), args['result']); return json({ ok: true });
    case AutomationTool.Cancel: await service.cancel(id()); return json({ ok: true });
    case AutomationTool.Resume: return json((await service.resume(id())));
    case AutomationTool.Merged: await service.merged(id(), token()); return json({ ok: true });
    default: return undefined;
  }
}
