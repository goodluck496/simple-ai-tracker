import { Component, Input, OnChanges } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { SelectModule } from 'primeng/select';
import { WorkflowEngine, type WorkflowConditionContext } from '../../../../../shared/automation/workflow-engine';
import {
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  type WorkflowGraph,
  type WorkflowRunState,
} from '../../../../../shared/automation/workflow-graph';
import { getEdgeTriggerMeta } from './workflow-labels';

@Component({
  selector: 'sat-workflow-scenario',
  standalone: true,
  imports: [FormsModule, ButtonModule, CheckboxModule, SelectModule],
  template: `
    <p>Выберите признаки задачи и результаты узлов. Симуляция только рассчитывает маршрут.</p>
    <fieldset>
      <legend>Контекст задачи</legend>
      <label><p-checkbox [binary]="true" [(ngModel)]="context.hasPlan" /> Есть план</label>
      <label><p-checkbox [binary]="true" [(ngModel)]="context.touchesUi" /> Затрагивает UI</label>
      <label><p-checkbox [binary]="true" [(ngModel)]="context.requiresManualTest" /> Нужна ручная проверка</label>
    </fieldset>
    @if (nodes.length) {
      <fieldset>
        <legend>Результаты узлов</legend>
        @for (node of nodes; track node.id) {
          <label class="node-outcome">
            <span>{{ node.label }}</span>
            <p-select [options]="outcomeOptions" optionLabel="label" optionValue="value"
              [ariaLabel]="node.label" [(ngModel)]="outcomes[node.id]" appendTo="body" />
          </label>
        }
      </fieldset>
    }
    <button pButton type="button" label="Рассчитать маршрут" (click)="simulate()"></button>
    @if (result) {
      <section aria-live="polite">
        <h3>{{ result }}</h3>
        @if (route.length) {
          <ol>
            @for (step of route; track $index) {
              <li>{{ step }}</li>
            }
          </ol>
        }
      </section>
    }
  `,
  styles: [`
    fieldset { display: grid; gap: .75rem; margin: 0 0 1rem; }
    label { display: flex; align-items: center; gap: .5rem; }
    .node-outcome { justify-content: space-between; flex-wrap: wrap; }
  `],
})
export class WorkflowScenarioComponent implements OnChanges {
  @Input({ required: true }) public graph!: WorkflowGraph;

  public context = { hasPlan: true, touchesUi: false, requiresManualTest: false };
  public outcomes: Record<string, WorkflowEdgeTrigger> = {};
  public route: string[] = [];
  public result = '';
  public readonly outcomeOptions = [
    WorkflowEdgeTrigger.Pass,
    WorkflowEdgeTrigger.CheckFailed,
    WorkflowEdgeTrigger.ChangesRequested,
    WorkflowEdgeTrigger.Questions,
    WorkflowEdgeTrigger.Blocked,
    WorkflowEdgeTrigger.Error,
  ].map(value => ({ value, label: getEdgeTriggerMeta(value).label }));

  public get nodes() {
    return this.graph.nodes.filter(node =>
      node.kind === WorkflowNodeKind.Agent || node.kind === WorkflowNodeKind.Check || node.kind === WorkflowNodeKind.Action);
  }

  public ngOnChanges(): void {
    this.outcomes = Object.fromEntries(this.nodes.map(node => [node.id, WorkflowEdgeTrigger.Pass]));
    this.result = '';
    this.route = [];
  }

  public simulate(): void {
    const startedAt = Date.now();
    const context: WorkflowConditionContext = { ...this.context };
    const nodes = new Map(this.graph.nodes.map(node => [node.id, node]));
    const edges = new Map(this.graph.edges.map(edge => [edge.id, edge]));
    const describeTrace = (state: WorkflowRunState) => state.trace.map(entry => {
      const node = nodes.get(entry.nodeId)?.label ?? entry.nodeId;
      const edge = entry.edgeId ? edges.get(entry.edgeId) : undefined;
      const via = edge ? `через «${edge.label || getEdgeTriggerMeta(edge.on).label}» → ` : '';
      return `${via}${entry.summary ?? node}`;
    });

    let state = WorkflowEngine.start(this.graph, new Date(startedAt).toISOString(), context);
    this.route = describeTrace(state);
    this.result = 'Достигнут лимит симуляции (64 шага)';
    for (let step = 0; step < 64; step++) {
      const node = state.activeNodeId ? nodes.get(state.activeNodeId) : undefined;
      if (!node || node.kind === WorkflowNodeKind.Human) {
        this.result = node ? `Ожидает человека · ${node.label}` : 'Маршрут завершён';
        return;
      }
      const trigger = this.outcomes[node.id] ?? WorkflowEdgeTrigger.Pass;
      this.route.push(`${node.label} · ${getEdgeTriggerMeta(trigger).label}`);
      const now = new Date(startedAt + step + 1).toISOString();
      const next = WorkflowEngine.step(this.graph, state, { now, trigger, conditionContext: context });
      this.route.push(...describeTrace({ ...next.state, trace: next.state.trace.filter(entry => entry.startedAt === now) }));
      state = next.state;
      switch (next.outcome) {
        case 'completed':
          this.result = 'Маршрут завершён';
          return;
        case 'waiting_human':
          this.result = `Ожидает человека · ${next.nextNode?.label ?? node.label}`;
          return;
        case 'stop_exhausted':
          this.result = next.traversedEdge
            ? `Маршрут остановлен · исчерпан лимит перехода «${next.traversedEdge.label || getEdgeTriggerMeta(next.traversedEdge.on).label}»`
            : `Маршрут остановлен · ${node.label}, нет перехода для результата «${getEdgeTriggerMeta(trigger).label}»`;
          return;
        case 'escalated':
          this.result = `Требуется решение человека · ${node.label}`;
          return;
      }
    }
  }
}
