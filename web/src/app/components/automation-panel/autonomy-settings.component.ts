import { Component, Input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckboxModule } from 'primeng/checkbox';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import type { AutomationSettings } from '../../../../../shared/automation/contracts';

@Component({
  selector: 'sat-autonomy-settings',
  standalone: true,
  imports: [FormsModule, CheckboxModule, InputNumberModule, InputTextModule],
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
          <strong>Защита автономного режима (Circuit Breaker, суточный бюджет, Watchdog)</strong>
          @if (settings.autonomySafety?.paused) {
            <div class="cb-alert">
              <span>⚠️ {{ settings.autonomySafety?.pauseReason || 'Авто-очередь приостановлена (Circuit Breaker)' }}</span>
              <button type="button" class="cb-reset" (click)="resetPause()">Снять паузу</button>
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
    .safety-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
    .cb-alert { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.45); font-size: 12px; }
    .cb-reset { padding: 4px 10px; border-radius: 6px; border: 1px solid rgba(248, 113, 113, 0.6); background: transparent; color: inherit; cursor: pointer; font-size: 12px; font-weight: 600; }
  `],
})
export class AutonomySettingsComponent {
  @Input({ required: true }) public settings!: AutomationSettings;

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
    this.patchSafety({ paused: false, pauseReason: undefined });
  }
}
