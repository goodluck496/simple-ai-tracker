import { Component, Input, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import type { AutomationSettings, AutonomySafetyStatus } from '../../../../../shared/automation/contracts';
import { TrackerApiService } from '../../services/tracker-api.service';

@Component({
  selector: 'sat-autonomy-settings',
  standalone: true,
  imports: [FormsModule, ButtonModule, CheckboxModule, InputNumberModule, InputTextModule],
  template: `
    <div class="panel-card autonomy-card">
      <div class="panel-card-header">
        <h4>Автономность и самоулучшение</h4>
        <p class="card-hint">Настройки автоматического продолжения, событийной постановки в очередь, автослияния доверенных задач и автозапуска мета-графа улучшений.</p>
      </div>
      <div class="card-body autonomy-grid">
        <label class="checkbox-inline">
          <p-checkbox [binary]="true" [ngModel]="settings.autoResumeOnAnswer === true"
            (ngModelChange)="settings.autoResumeOnAnswer = $event" ariaLabel="Авто-возобновление после ответов на вопросы" />
          <span>Автоматически возобновлять запуск после ответа на все открытые вопросы</span>
        </label>

        <label class="checkbox-inline">
          <p-checkbox [binary]="true" [ngModel]="settings.autoMergeTrusted === true"
            (ngModelChange)="settings.autoMergeTrusted = $event" ariaLabel="Автослияние доверенных задач" />
          <span>Автослияние для доверенных задач (trustedExecution, Local merge, Reviewer, без ручных критериев)</span>
        </label>

        <label class="field-row">
          <span>ID фичи для карточек сбоев и самоулучшения (например, SAT-55 или SAT-66)</span>
          <input pInputText type="text" [ngModel]="settings.improvementFeatureId ?? ''"
            (ngModelChange)="settings.improvementFeatureId = $event.trim() || undefined" placeholder="SAT-55" />
        </label>

        <div class="sub-box">
          <label class="checkbox-inline">
            <p-checkbox [binary]="true" [ngModel]="settings.autoEnqueue?.enabled === true"
              (ngModelChange)="toggleAutoEnqueue($event)" ariaLabel="Событийная авто-очередь" />
            <strong>Событийная авто-постановка задач в очередь</strong>
          </label>
          @if (settings.autoEnqueue?.enabled) {
            <div class="sub-fields">
              <label class="checkbox-inline">
                <p-checkbox [binary]="true" [ngModel]="settings.autoEnqueue?.onReady === true"
                  (ngModelChange)="patchAutoEnqueue({ onReady: $event })" />
                <span>Когда задача перешла в статус ready</span>
              </label>
              <label class="checkbox-inline">
                <p-checkbox [binary]="true" [ngModel]="settings.autoEnqueue?.onUnblocked === true"
                  (ngModelChange)="patchAutoEnqueue({ onUnblocked: $event })" />
                <span>Когда закрыт последний блокер (blocked_by)</span>
              </label>
              <label class="field-row">
                <span>Тег-триггер (необязательно, например auto)</span>
                <input pInputText type="text" [ngModel]="settings.autoEnqueue?.triggerTag ?? ''"
                  (ngModelChange)="patchAutoEnqueue({ triggerTag: $event.trim() || undefined })" placeholder="auto" />
              </label>
            </div>
          }
        </div>

        <div class="sub-box">
          <label class="checkbox-inline">
            <p-checkbox [binary]="true" [ngModel]="settings.selfImprovement?.enabled === true"
              (ngModelChange)="toggleSelfImprovement($event)" ariaLabel="Авто-триггер мета-графа самоулучшения" />
            <strong>Авто-триггер мета-графа «Самоулучшение» при повторяющихся сбоях</strong>
          </label>
          @if (settings.selfImprovement?.enabled) {
            <div class="sub-fields">
              <label class="field-row">
                <span>Порог повторов одного кластера сбоев (minRepeats)</span>
                <p-inputnumber [min]="2" [max]="20" [step]="1" [useGrouping]="false"
                  [ngModel]="settings.selfImprovement?.minRepeats ?? 3"
                  (ngModelChange)="patchSelfImprovement({ minRepeats: $event ?? 3 })" />
              </label>
              <label class="checkbox-inline">
                <p-checkbox [binary]="true" [ngModel]="settings.selfImprovement?.autoEnqueueMeta === true"
                  (ngModelChange)="patchSelfImprovement({ autoEnqueueMeta: $event })" />
                <span>Автоматически ставить карточку в очередь по пресету «Мета-граф: Самоулучшение»</span>
              </label>
            </div>
          }
        </div>
        <div class="sub-box">
          <div class="safety-header">
            <strong>Защита автономного режима (Circuit Breaker, суточный бюджет, Watchdog)</strong>
            <div class="safety-actions">
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-refresh" label="Статус" [loading]="loadingSafety" (click)="refreshSafetyStatus()"></button>
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-shield" label="Диагностика (Preflight)" [loading]="loadingPreflight" (click)="runPreflight()"></button>
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-clock" label="Watchdog" [loading]="loadingWatchdog" (click)="triggerWatchdog()"></button>
            </div>
          </div>

          @if (safetyStatus) {
            <div class="safety-metrics">
              <span class="metric-pill" [class.is-bad]="!safetyStatus.allowed">
                {{ safetyStatus.allowed ? '🟢 Авто-очередь активна' : '🔴 Заблокирована (' + (safetyStatus.tripped || 'pause') + ')' }}
              </span>
              <span class="metric-pill">Падений подряд: <b>{{ safetyStatus.consecutiveFailures }}</b></span>
              <span class="metric-pill">Запусков за 24ч: <b>{{ safetyStatus.dailyRuns }}</b></span>
              <span class="metric-pill">Токенов за 24ч: <b>{{ safetyStatus.dailyInputTokens.toLocaleString('ru-RU') }}</b></span>
              <span class="metric-pill" [class.is-warn]="safetyStatus.staleRunIds.length > 0">
                Зависших: <b>{{ safetyStatus.staleRunIds.length }}</b>
              </span>
            </div>
          }

          @if (settings.autonomySafety?.paused || safetyStatus?.paused) {
            <div class="cb-alert">
              <span>⚠️ {{ safetyStatus?.reason || settings.autonomySafety?.pauseReason || 'Авто-очередь приостановлена (Circuit Breaker)' }}</span>
              <button pButton type="button" size="small" severity="danger" [outlined]="true"
                label="Снять паузу" [loading]="resettingBreaker" (click)="resetPause()"></button>
            </div>
          }

          @if (watchdogFeedback) {
            <div class="info-banner">{{ watchdogFeedback }}</div>
          }

          @if (preflightReport) {
            <div class="preflight-box" [class.is-ok]="preflightReport.ok" [class.is-err]="!preflightReport.ok">
              <div>
                <strong>{{ preflightReport.ok ? '✅ MCP Preflight: всё готово' : '❌ MCP Preflight: найдены проблемы' }}</strong>
                <span class="preflight-meta"> (проверено серверов: {{ preflightReport.checkedServers }})</span>
              </div>
              @if (preflightReport.issues.length) {
                <ul class="preflight-list">
                  @for (issue of preflightReport.issues; track issue.target + issue.code) {
                    <li>[{{ issue.severity === 'error' ? 'Ошибка' : 'Предупреждение' }}] {{ issue.message }}</li>
                  }
                </ul>
              }
            </div>
          }

          <div class="safety-grid">
            <label class="field-row">
              <span>Circuit Breaker: пауза после N падений подряд (0 — выкл)</span>
              <p-inputnumber [min]="0" [max]="50" [step]="1" [useGrouping]="false"
                [ngModel]="settings.autonomySafety?.circuitBreakerMaxConsecutiveFailures ?? 3"
                (ngModelChange)="patchSafety({ circuitBreakerMaxConsecutiveFailures: $event ?? 3 })" />
            </label>
            <label class="field-row">
              <span>Суточный лимит авто-запусков (0 — без лимита)</span>
              <p-inputnumber [min]="0" [max]="500" [step]="1" [useGrouping]="false"
                [ngModel]="settings.autonomySafety?.maxDailyAutoRuns ?? 0"
                (ngModelChange)="patchSafety({ maxDailyAutoRuns: $event ?? 0 })" />
            </label>
            <label class="field-row">
              <span>Суточный лимит входных токенов (0 — без лимита)</span>
              <p-inputnumber [min]="0" [max]="500000000" [step]="100000"
                [ngModel]="settings.autonomySafety?.maxDailyInputTokens ?? 0"
                (ngModelChange)="patchSafety({ maxDailyInputTokens: $event ?? 0 })" />
            </label>
            <label class="field-row">
              <span>Watchdog: простой запуска без прогресса, мин (0 — выкл)</span>
              <p-inputnumber [min]="0" [max]="240" [step]="5" [useGrouping]="false"
                [ngModel]="settings.autonomySafety?.watchdogStaleMinutes ?? 0"
                (ngModelChange)="patchSafety({ watchdogStaleMinutes: $event ?? 0 })" />
            </label>
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [`
    .autonomy-card { margin-top: 14px; }
    .autonomy-grid { display: grid; gap: 12px; }
    .checkbox-inline { display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 13px; }
    .field-row { display: grid; gap: 4px; max-width: 420px; font-size: 12px; }
    .sub-box { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid var(--p-content-border-color, #334155); border-radius: 10px; }
    .sub-fields { display: grid; gap: 8px; padding-left: 24px; }
    .safety-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .safety-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .safety-metrics { display: flex; gap: 6px; flex-wrap: wrap; }
    .metric-pill { padding: 3px 8px; border-radius: 999px; font-size: 11px; background: rgba(148, 163, 184, 0.14); border: 1px solid rgba(148, 163, 184, 0.28); }
    .metric-pill.is-bad { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.45); }
    .metric-pill.is-warn { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.45); }
    .safety-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
    .cb-alert { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.45); font-size: 12px; }
    .info-banner { padding: 6px 10px; border-radius: 8px; font-size: 12px; background: rgba(56, 189, 248, 0.12); border: 1px solid rgba(56, 189, 248, 0.35); }
    .preflight-box { padding: 8px 10px; border-radius: 8px; font-size: 12px; }
    .preflight-box.is-ok { background: rgba(16, 185, 129, 0.12); border: 1px solid rgba(16, 185, 129, 0.4); }
    .preflight-box.is-err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.45); }
    .preflight-meta { opacity: 0.78; }
    .preflight-list { margin: 6px 0 0 18px; padding: 0; display: grid; gap: 3px; }
  `],
})
export class AutonomySettingsComponent implements OnInit {
  private readonly api = inject(TrackerApiService);

  @Input({ required: true }) public settings!: AutomationSettings;

  public safetyStatus: AutonomySafetyStatus | null = null;
  public loadingSafety = false;
  public resettingBreaker = false;
  public loadingWatchdog = false;
  public loadingPreflight = false;
  public watchdogFeedback = '';
  public preflightReport: { ok: boolean; checkedAt: string; checkedServers: number; issues: { severity: 'error' | 'warning'; code: string; target: string; message: string }[] } | null = null;

  public ngOnInit(): void {
    this.refreshSafetyStatus();
  }

  public refreshSafetyStatus(): void {
    this.loadingSafety = true;
    this.api.safe(this.api.getAutonomySafetyStatus()).subscribe(status => {
      this.loadingSafety = false;
      if (status) this.safetyStatus = status;
    });
  }

  public runPreflight(): void {
    this.loadingPreflight = true;
    this.api.safe(this.api.checkAutomationPreflight()).subscribe(report => {
      this.loadingPreflight = false;
      if (report) this.preflightReport = report;
    });
  }

  public triggerWatchdog(): void {
    this.loadingWatchdog = true;
    this.watchdogFeedback = '';
    this.api.safe(this.api.runAutonomyWatchdog()).subscribe(res => {
      this.loadingWatchdog = false;
      if (res) {
        this.watchdogFeedback = res.requeued.length || res.failed.length
          ? `Watchdog: перезапущено ${res.requeued.length}, остановлено ${res.failed.length}.`
          : 'Watchdog: зависших запусков не обнаружено.';
        this.refreshSafetyStatus();
      }
    });
  }

  public toggleAutoEnqueue(enabled: boolean): void {
    this.settings.autoEnqueue = { ...(this.settings.autoEnqueue ?? { enabled }), enabled };
  }

  public patchAutoEnqueue(patch: Partial<NonNullable<AutomationSettings['autoEnqueue']>>): void {
    this.settings.autoEnqueue = { enabled: true, ...(this.settings.autoEnqueue ?? {}), ...patch };
  }

  public toggleSelfImprovement(enabled: boolean): void {
    this.settings.selfImprovement = { ...(this.settings.selfImprovement ?? { enabled, minRepeats: 3 }), enabled };
  }

  public patchSelfImprovement(patch: Partial<NonNullable<AutomationSettings['selfImprovement']>>): void {
    this.settings.selfImprovement = { enabled: true, ...(this.settings.selfImprovement ?? {}), ...patch };
  }

  public patchSafety(patch: Partial<NonNullable<AutomationSettings['autonomySafety']>>): void {
    this.settings.autonomySafety = { ...(this.settings.autonomySafety ?? {}), ...patch };
  }

  public resetPause(): void {
    this.resettingBreaker = true;
    this.patchSafety({ paused: false, pauseReason: undefined });
    this.api.safe(this.api.resetCircuitBreaker()).subscribe(status => {
      this.resettingBreaker = false;
      if (status) this.safetyStatus = status;
    });
  }
}
