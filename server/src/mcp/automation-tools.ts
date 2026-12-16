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
        result: { type: 'object', additionalProperties: true }, error: { type: 'string' }, platform: { type: 'string' }, phase: { type: 'string' },
      },
    },
  }));
}

export function dispatchAutomationTool(app: AppContainer, name: string, args: Args): McpTextResult | Promise<McpTextResult> | undefined {
  const service = app.automationService;
  const id = () => requireString(args, 'id');
  const token = () => requireString(args, 'leaseToken');
  switch (name) {
    case AutomationTool.Configure: return json(service.configure(args['settings']));
    case AutomationTool.Settings: return json(service.settings());
    case AutomationTool.TaskTeam: return json(service.taskTeam(requireString(args, 'taskId'), args['phase'] === 'reset' ? null : args['settings']));
    case AutomationTool.HostStatus: return json(service.projects.status());
    case AutomationTool.WorkerStart: return json(service.projects.enqueue({ action: 'start-worker', path: '' }));
    case AutomationTool.WorkerStop: return json(service.projects.enqueue({ action: 'stop-worker', path: '' }));
    case AutomationTool.HostPoll:
      return json(service.projects.poll(
        requireString(args, 'workerId'),
        asString(args, 'platform'),
        (args['result'] as { execution?: ExecutionStatus } | undefined)?.execution,
        (args['result'] as { mcpSecretPublicKey?: string } | undefined)?.mcpSecretPublicKey,
      ));
    case AutomationTool.HostComplete:
      service.completeHost(id(), token(), args['result'] as ProjectResult | undefined, asString(args, 'error'));
      return json({ ok: true });
    case AutomationTool.ListRuns: return json(service.list(asString(args, 'taskId')));
    case AutomationTool.GetRun: return json(service.detail(id()));
    case AutomationTool.History: return json(service.queue(true, asString(args, 'taskId')));
    case AutomationTool.Archive: service.hide(id()); return json({ ok: true });
    case AutomationTool.Cleanup: return json(service.cleanup(id(), (args['result'] as { discard?: boolean } | undefined)?.discard === true));
    case AutomationTool.Delete: service.deleteRun(id(), asBoolean(args, 'force')); return json({ ok: true });
    case AutomationTool.Enqueue: return service.enqueueWithPreflight(requireString(args, 'taskId'), args['settings'], false).then(json);
    case AutomationTool.EnqueueBatch: return service.enqueueBatchWithPreflight(args['taskIds'], args['settings'], args['requestId']).then(runs => json({ runs }));
    case AutomationTool.ExtendBudget: return json(service.extendBudget(id(), args['settings']));
    case AutomationTool.Claim: {
      const worker = requireString(args, 'workerId');
      const claimed = service.claim(worker);
      if (!claimed && args.phase === 'wait' && app.db.waitForQueue) {
        return app.db.waitForQueue().then(() => json(service.claim(worker)));
      }
      return json(claimed);
    }
    case AutomationTool.Heartbeat: return json(service.heartbeat(id(), token(), args['phase'] === 'recovery', args['phase'] === 'publish'));
    case AutomationTool.Progress: service.progress(id(), token(), requireString(args, 'text'), asString(args, 'phase') as RunPhase | undefined); return json({ ok: true });
    case AutomationTool.BeginStage: return json(service.beginWorkerStage(id(), token(), args['phase'] === 'resolver', args['result'] as import('../../../shared/automation/agent-context.js').AgentContextInput | undefined));
    case AutomationTool.Checkout: service.checkout(id(), token(), args['result']); return json({ ok: true });
    case AutomationTool.ReviewEvidence: return json(service.reviewEvidence(id(), token()));
    case AutomationTool.StageSkills: return json(service.stageSkills(id(), token()));
    case AutomationTool.StageAudit: service.recordStageAudit(args['record'] as StageAuditRecord); return json({ ok: true });
    case AutomationTool.Integration: service.integration(id(), token(), args['result']); return json({ ok: true });
    case AutomationTool.CheckExecution: return json(service.checkExecution(id(), token(), args['result'], args['phase'] === 'begin'));
    case AutomationTool.Usage: service.usage(id(), token(), requireString(args, 'attemptId'), args['usage'], args['finished'] === true); return json({ ok: true });
    case AutomationTool.Checkpoint: return json(service.checkpoint(id(), token(), requireString(args, 'attemptId'), args['result']));
    case AutomationTool.CompleteWorkflowNode:
      return json(service.completeWorkflowNode(id(), token(), requireString(args, 'branch'), requireString(args, 'commitSha'), args['result']));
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
        ? service.completeWorkerStage([...completion], result.workflowReceipts, result?.saboteur)
        : service.completeStage(...completion, undefined, result?.saboteur));
    }
    case AutomationTool.Fail: service.fail(id(), token(), requireString(args, 'text'), asString(args, 'error'), args['result']); return json({ ok: true });
    case AutomationTool.Cancel: service.cancel(id()); return json({ ok: true });
    case AutomationTool.Resume: return json(service.resume(id()));
    case AutomationTool.Merged: service.merged(id(), token()); return json({ ok: true });
    default: return undefined;
  }
}
