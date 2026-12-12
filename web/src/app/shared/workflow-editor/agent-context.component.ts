import { Component, Input, OnChanges, OnDestroy, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { DatePipe, DecimalPipe, JsonPipe } from '@angular/common';
import { Subscription } from 'rxjs';
import { publicUrl } from '../../services/public-url';
import type { AgentRun } from '../../../../../shared/automation/contracts';
import type { UsageAttempt } from '../../../../../shared/automation/token-usage';
import type { AgentContextSnapshot } from '../../../../../shared/automation/agent-context';

@Component({
  selector: 'sat-agent-context',
  standalone: true,
  imports: [FormsModule, DatePipe, DecimalPipe, JsonPipe],
  template: `
    @if (current; as a) {
      <label>Вызов агента
        <select [ngModel]="a.id" (ngModelChange)="choose($event)">
          @for (item of calls; track item.id) {
            <option [value]="item.id">{{ item.startedAt | date:'dd.MM HH:mm:ss' }} · {{ item.model }}</option>
          }
        </select>
      </label>
      @if (error) { <p role="alert">{{ error }} <button (click)="load()">Повторить</button></p> }
      @else if (snapshot) {
        @let s = snapshot;
        <div class="mode">{{ modes[s.mode] }} · {{ a.runner }}</div>
        <div class="stats">
          <div><b>{{ (s.promptChars + s.instruction.length) | number }}</b> знаков промпта</div>
          <div><b>{{ a.usage ? (a.usage.inputTokens | number) : '—' }}</b> входных токенов</div>
        </div>
        <small>Токены за весь вызов по отчёту провайдера. Изображений — {{ s.images }}.</small>
        @if (s.mode === 'session') { <p>Воркер запросил продолжение диалога. Внутренняя история CLI недоступна.</p> }
        @if (s.mode === 'history') { <p>Передано итогов — {{ s.turns?.length ?? 0 }} из последних шести. До 1200 знаков на итог и 2400 на план.</p> }
        @if (s.codeMap ?? s.report?.codeMap; as map) {
          <details open><summary>Карта кода · {{ map.references.length }}</summary>
            <small>Снимок Git {{ map.sha.slice(0, 10) }}</small>
            @for (ref of map.references; track $index) {
              <div class="reference">
                <b>{{ kinds[ref.kind] }}</b> · {{ ref.indexed ? 'CodeGraph + файл' : 'Файл' }}
                <code>{{ ref.file }}:{{ ref.line }}</code>
                <code>{{ ref.symbol }}</code>
                {{ ref.reason }}
              </div>
            }
            <b>Навыки для задачи</b>
            @for (skill of map.skills; track skill.id) {
              <p>{{ skill.id }} — {{ skill.reason }}</p>
            } @empty { <p>Дополнительные навыки не нужны.</p> }
          </details>
        }
        @if (s.memory) {
          <details open><summary>Память реализации · .sat/memory.md</summary>
            @if (s.omitted) { <p>За пределами файла осталось этапов — {{ s.omitted }}.</p> }
            <pre>{{ s.memory }}</pre>
          </details>
        } @else { <p>Память предыдущих этапов не передавалась.</p> }
        @if (s.turns?.length) {
          <details><summary>История профиля</summary>
            @for (turn of s.turns; track $index) {
              <b>{{ turn.node }} · {{ turn.verdict }}</b><pre>{{ turn.summary }}{{ turn.plan ? '\n' + turn.plan : '' }}</pre>
            }
          </details>
        }
        <details><summary>Промпт воркера</summary>
          <small>Снимок до вызова раннера. Известные секреты скрыты.</small>
          @if (s.promptChars > s.prompt.length) { <p>Показано начало промпта. Ограничена только копия для просмотра.</p> }
          <pre>{{ s.prompt }}{{ s.instruction }}</pre>
        </details>
        @if (s.report || s.note) {
          <details><summary>Результат и артефакты</summary><pre>{{ (s.report ?? s.note) | json }}</pre></details>
        }
        @if (all.length > 1) {
          <label>Сравнить с другим вызовом
            <select [ngModel]="compareId" (ngModelChange)="compare($event)">
              <option value="">Выбрать этап</option>
              @for (item of all; track item.id) {
                @if (item.id !== a.id) { <option [value]="item.id">{{ item.startedAt | date:'HH:mm:ss' }} · {{ label(item) }}</option> }
              }
            </select>
          </label>
          @if (other; as old) {
            <small>{{ modes[old.mode] }} → {{ modes[s.mode] }} · {{ old.promptChars + old.instruction.length }} → {{ s.promptChars + s.instruction.length }} знаков</small>
            <details open><summary>Изменения в строках промпта</summary><pre>{{ difference }}</pre></details>
            <details><summary>Память для сравнения</summary><pre>{{ old.memory || 'Не передавалась' }}</pre></details>
          } @else if (compareId) { <small>{{ compareError || 'Загружаю…' }}</small> }
        }
        <button type="button" (click)="load()">Обновить снимок</button>
      } @else { <p>Загружаю контекст…</p> }
    } @else { <p>Для этого узла пока нет снимков. Они появятся после запуска с обновлённым воркером.</p> }
  `,
  styles: [`
    :host { display:grid; gap:10px; min-width:0; font-size:13px; overflow-wrap:anywhere }
    label { display:grid; gap:5px; font-weight:600; min-width:0 }
    select,button { width:100%; min-width:0; border:1px solid #94a3b8; border-radius:8px; padding:8px; color:#1e293b; background:white }
    button,summary { cursor:pointer; font-weight:650 }
    .mode { background:#dcfce7; color:#14532d; border-radius:8px; padding:8px }
    .reference { margin:8px 0; padding:8px; border-left:3px solid #0f766e; background:#f0fdfa }
    code { display:block; margin:4px 0 }
    .stats { display:grid; grid-template-columns:1fr 1fr; gap:8px }
    .stats div { background:#e2e8f0; border-radius:8px; padding:8px; font-size:11px }
    .stats b { display:block; font-size:17px }
    p { margin:0 } small { color:#475569; font-size:12px }
    details { min-width:0; border-top:1px solid #cbd5e1; padding-top:8px }
    pre { white-space:pre-wrap; word-break:break-word; max-height:330px; overflow:auto; padding:10px; background:#f1f5f9; font:12px/1.55 monospace }
  `],
})
export class AgentContextComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) run!: AgentRun;
  @Input({ required: true }) nodeId!: string;
  private http = inject(HttpClient);
  private request?: Subscription;
  private comparison?: Subscription;
  private key = '';
  kinds = { entry: 'Вход', change: 'Изменение', caller: 'Вызов', test: 'Тест', pattern: 'Пример' };
  modes = { session: 'Нативная сессия', history: 'История профиля', fresh: 'Новый диалог', blind: 'Слепой режим' };
  calls: UsageAttempt[] = [];
  all: UsageAttempt[] = [];
  current?: UsageAttempt;
  snapshot?: AgentContextSnapshot;
  other?: AgentContextSnapshot;
  compareId = '';
  difference = '';
  error = '';
  compareError = '';

  ngOnChanges() {
    this.all = (this.run.usageAttempts ?? []).filter(a => a.contextNodeId).reverse();
    this.calls = this.all.filter(a => a.contextNodeId === this.nodeId);
    const key = this.run.id + '/' + this.nodeId;
    const previous = this.current;
    this.current = (this.key === key && this.calls.find(a => a.id === previous?.id)) || this.calls[0];
    if (key !== this.key || previous?.id !== this.current?.id || previous?.finished !== this.current?.finished) this.load();
    this.key = key;
  }
  label(a: UsageAttempt) {
    return this.run.settings.workflowGraph?.nodes.find(n => n.id === a.contextNodeId)?.label ?? a.role;
  }
  choose(id: string) {
    this.current = this.calls.find(a => a.id === id);
    this.load();
  }
  private fetch(id: string) {
    return this.http.get<AgentContextSnapshot>(publicUrl('/api/automation/runs/' + encodeURIComponent(this.run.id) + '/context/' + encodeURIComponent(id)));
  }
  load() {
    this.request?.unsubscribe();
    this.compare('');
    this.snapshot = undefined;
    this.error = '';
    if (this.current) this.request = this.fetch(this.current.id).subscribe({
      next: data => this.snapshot = data,
      error: () => this.error = 'Не удалось загрузить контекст.',
    });
  }
  compare(id: string) {
    this.comparison?.unsubscribe();
    this.compareError = '';
    this.compareId = id;
    this.other = undefined;
    if (!id || !this.snapshot) return;
    const current = this.snapshot;
    this.comparison = this.fetch(id).subscribe({
      next: data => {
        this.other = data;
        const lines = (s: AgentContextSnapshot) => new Set((s.prompt + s.instruction).split('\n').filter(Boolean));
        const a = lines(data), b = lines(current);
        this.difference = [...[...a].filter(v => !b.has(v)).map(v => '− ' + v),
          ...[...b].filter(v => !a.has(v)).map(v => '+ ' + v)].join('\n') || 'Состав строк совпадает.';
      },
      error: () => this.compareError = 'Не удалось загрузить сравнение.',
    });
  }
  ngOnDestroy() { this.request?.unsubscribe(); this.comparison?.unsubscribe(); }
}
