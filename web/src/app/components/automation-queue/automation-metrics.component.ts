import { ChangeDetectionStrategy, Component, ElementRef, EventEmitter, Input, Output, afterNextRender, inject, signal } from '@angular/core';
import { DevelopmentPilotComponent } from './development-pilot.component';
import { DatePipe, DecimalPipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { MessageModule } from 'primeng/message';
import { PanelModule } from 'primeng/panel';
import { SkeletonModule } from 'primeng/skeleton';
import { TableModule } from 'primeng/table';
import { catchError, combineLatest, map, of, startWith, switchMap, timer } from 'rxjs';
import type { ImprovementMetrics, ImprovementOccurrence, ImprovementPeriod, ImprovementProposal } from '../../../../../shared/automation/improvement-metrics';
import { WorkspaceService } from '../../services/workspace.service';

type MetricsState = { loading: boolean; data: ImprovementMetrics | null; error: string };

interface SkillUsageRow {
  skillId: string;
  name: string;
  description: string;
  reads: number;
  offered: number;
  uses: number;
  uniqueRuns: number;
  roles: string[];
  lastUsedAt: string | null;
  unused: boolean;
}

interface McpUsageRow {
  discovered: boolean;
  serverName: string;
  toolName: string;
  calls: number;
  errors: number;
  errorRate: number;
  avgDurationMs: number;
  uniqueRuns: number;
  roles: string[];
  lastCalledAt: string | null;
  unused: boolean;
}

@Component({
  selector: 'sat-automation-metrics', standalone: true,
  imports: [DevelopmentPilotComponent, DatePipe, DecimalPipe, FormsModule, ButtonModule, DatePickerModule, MessageModule, PanelModule, SkeletonModule, TableModule],
  templateUrl: './automation-metrics.component.html', styleUrl: './automation-metrics.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AutomationMetricsComponent {
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly http = inject(HttpClient);
  private readonly workspace = inject(WorkspaceService);
  @Output() public readonly inspect = new EventEmitter<ImprovementOccurrence>();
  @Output() public readonly openTask = new EventEmitter<{ taskId: string; runId: string }>();
  @Output() public readonly periodChanged = new EventEmitter<ImprovementPeriod>();
  private readonly initialTo = new Date();
  public dates: Date[] = [new Date(this.initialTo.getTime() - 30 * 86400000), this.initialTo];
  public readonly period = signal<ImprovementPeriod>({ from: this.dates[0].toISOString(), to: this.dates[1].toISOString() });
  @Input() public set savedPeriod(value: ImprovementPeriod | null) {
    if (!value) return;
    this.period.set(value);
    this.dates = [new Date(value.from), new Date(Date.parse(value.to) - 1)];
  }
  private readonly refresh = signal(0);
  public readonly validationError = signal('');
  public readonly state = toSignal(combineLatest([
    toObservable(this.period), toObservable(this.workspace.current), toObservable(this.refresh),
  ]).pipe(switchMap(([period]) => this.http.get<ImprovementMetrics>('/api/automation/metrics', { params: { ...period } }).pipe(
    map(data => ({ loading: false, data, error: '' })),
    catchError(() => of({ loading: false, data: null, error: 'Не удалось загрузить метрики. Повторите попытку.' })),
    startWith({ loading: true, data: null, error: '' }),
  ))), { initialValue: { loading: true, data: null, error: '' } as MetricsState });

  private readonly usageRefresh = combineLatest([
    toObservable(this.workspace.current), toObservable(this.refresh), timer(0, 15000),
  ]);
  private readonly skills = toSignal(this.usageRefresh.pipe(switchMap(() =>
    this.http.get<SkillUsageRow[]>('/api/automation/skills/metrics').pipe(catchError(() => of(null))),
  )));
  private readonly mcps = toSignal(this.usageRefresh.pipe(switchMap(() =>
    this.http.get<McpUsageRow[]>('/api/automation/mcp/metrics').pipe(catchError(() => of(null))),
  )));
  public readonly skillMetrics = () => this.skills() ?? [];
  public readonly mcpMetrics = () => this.mcps() ?? [];
  public readonly skillError = () => this.skills() === null;
  public readonly mcpError = () => this.mcps() === null;

  public maxSkillUses(): number {
    return Math.max(1, ...this.skillMetrics().map(s => s.uses));
  }

  public maxMcpCalls(): number {
    return Math.max(1, ...this.mcpMetrics().map(m => m.calls));
  }

  public unusedSkillCount(): number {
    return this.skillMetrics().filter(s => s.unused).length;
  }

  public totalMcpCalls(): number {
    return this.mcpMetrics().reduce((sum, m) => sum + m.calls, 0);
  }

  public barWidth(value: number, max: number): number {
    if (value <= 0 || max <= 0) return 0;
    return Math.max(4, Math.round((value / max) * 100));
  }

  constructor() { afterNextRender(() => this.element.nativeElement.querySelector<HTMLElement>('#metrics-heading')?.focus()); }

  public applyPeriod(): void {
    const [from, last] = this.dates ?? [];
    if (!(from instanceof Date) || !(last instanceof Date) || !Number.isFinite(+from) || !Number.isFinite(+last) || from > last) {
      this.validationError.set('Выберите начало и конец периода.'); return;
    }
    // The date picker selects inclusive local calendar dates; the API uses [from, to).
    const start = new Date(from); start.setHours(0, 0, 0, 0);
    const to = new Date(last); to.setHours(0, 0, 0, 0); to.setDate(to.getDate() + 1);
    this.validationError.set('');
    const period = { from: start.toISOString(), to: to.toISOString() };
    this.period.set(period);
    this.periodChanged.emit(period);
  }

  public retry(): void { this.refresh.update(value => value + 1); }
  public proposalStatus = signal('');
  public proposalBusy = signal('');

  public applyProposal(proposal: ImprovementProposal, enqueueMeta: boolean): void {
    this.proposalBusy.set(proposal.causeKey);
    this.proposalStatus.set('');
    this.http.post<{ taskId: string; run?: { id: string } }>('/api/automation/improvements/apply', {
      ...proposal,
      enqueueMeta,
    }).subscribe({
      next: result => {
        this.proposalBusy.set('');
        this.proposalStatus.set(
          result.run
            ? `Создана/обновлена задача ${result.taskId} и запущен мета-граф (${result.run.id.slice(0, 8)}).`
            : `Задача улучшения ${result.taskId} готова в бэклоге.`,
        );
        this.retry();
      },
      error: () => {
        this.proposalBusy.set('');
        this.proposalStatus.set('Не удалось применить предложение. Проверьте настройки команды.');
      },
    });
  }

  public reviewLabel(value: ImprovementOccurrence['reviewState']): string {
    return value === 'repeated_after_done' ? 'Повтор после исправления' : 'Повторный случай';
  }
}
