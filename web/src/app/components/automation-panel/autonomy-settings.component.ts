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
}
