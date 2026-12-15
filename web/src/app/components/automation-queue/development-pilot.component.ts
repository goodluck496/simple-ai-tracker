import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { PILOT_LIMIT, pilotEntries, pilotSummary, type PilotEntry } from '../../../../../shared/automation/development-pilot';
import { WorkspaceService } from '../../services/workspace.service';

@Component({
  selector: 'sat-development-pilot',
  standalone: true,
  imports: [FormsModule, ButtonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './development-pilot.component.html',
  styles: [`
    details { border: 1px solid var(--p-content-border-color); border-radius: .65rem; padding: 1rem; }
    summary { cursor: pointer; font-weight: 600; }
    p, small { color: var(--p-text-muted-color); line-height: 1.5; }
    .scores, .entry, .add { display: flex; gap: .75rem; flex-wrap: wrap; align-items: end; }
    .scores { margin: 1rem 0; }
    .scores span { flex: 1 1 9rem; background: var(--p-content-hover-background); padding: .75rem; border-radius: .5rem; }
    strong { display: block; margin-top: .3rem; }
    .entry { padding: .8rem 0; border-top: 1px solid var(--p-content-border-color); }
    .identity { flex: 1 1 8rem; overflow-wrap: anywhere; }
    label { display: grid; gap: .3rem; font-size: .85rem; }
    select, input { background: var(--p-form-field-background); color: inherit; border: 1px solid var(--p-form-field-border-color); padding: .5rem; border-radius: .35rem; }
    input { width: 6rem; }
    a { color: var(--p-primary-color); }
  `],
})
export class DevelopmentPilotComponent {
  readonly tasks = input.required<{ taskId: string; runIds: string[] }[]>();
  readonly workspace = inject(WorkspaceService).current;
  readonly limit = PILOT_LIMIT;
  readonly warning = signal('');
  private readonly key = computed(() => 'sat:pilot:v1:' + this.workspace());
  readonly rows = linkedSignal<PilotEntry[]>(() => {
    const key = this.key();
    try { return pilotEntries(JSON.parse(localStorage.getItem(key) ?? '[]')); }
    catch { return []; }
  });
  readonly scores = computed(() => pilotSummary(this.rows()));
  readonly attempts = computed(() => new Map(this.tasks().map(t => [t.taskId, t.runIds])));
  readonly available = computed(() => this.tasks().filter(t => !this.rows().some(r => r.taskId === t.taskId)));

  add(id: string): void {
    if (this.available().some(t => t.taskId === id) && this.rows().length < this.limit) {
      this.save([...this.rows(), { taskId: id, review: '', quality: '', minutes: null, incidents: null }]);
    }
  }

  change(id: string, patch: Partial<PilotEntry> | null): void {
    this.save(this.rows().flatMap(row => row.taskId !== id ? [row] : patch ? [{ ...row, ...patch }] : []));
  }

  private save(values: PilotEntry[]): void {
    const rows = pilotEntries(values);
    this.rows.set(rows);
    try {
      localStorage.setItem(this.key(), JSON.stringify(rows));
      this.warning.set('');
    } catch {
      this.warning.set('Браузер не сохранил оценки. Они доступны только до закрытия панели.');
    }
  }
}
