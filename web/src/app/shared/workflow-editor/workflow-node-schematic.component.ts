import { Component, Input } from '@angular/core';
import type { CanvasNodeView } from './workflow-canvas.model';

/**
 * Pure Angular + inline cartoon SVG schematic preview shown when hovering a block.
 * Completely independent of the underlying graph canvas library.
 */
@Component({
  selector: 'sat-workflow-node-schematic',
  standalone: true,
  template: `
    <div class="schematic-card" [attr.data-kind]="nodeView.kind" role="tooltip">
      <div class="schematic-header">
        <span class="schematic-pill">{{ kindTitle }}</span>
        <strong>{{ nodeView.label }}</strong>
      </div>

      <div class="schematic-canvas" aria-hidden="true">
        @switch (nodeView.kind) {
          @case ('condition') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <path d="M 10 43 L 48 43" class="pipe-bg" />
              <polygon points="90,10 132,43 90,76 48,43" fill="#fef08a" stroke="#1e293b" stroke-width="3.5" stroke-linejoin="round" />
              <text x="90" y="47" text-anchor="middle" class="svg-label">IF ?</text>
              <path d="M 132 43 C 148 43 148 22 170 22" class="pipe-yes" />
              <path d="M 132 43 C 148 43 148 64 170 64" class="pipe-no" />
              <text x="158" y="16" text-anchor="middle" class="svg-branch yes">Да</text>
              <text x="158" y="79" text-anchor="middle" class="svg-branch no">Нет</text>
            </svg>
          }
          @case ('agent') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <rect x="48" y="16" width="84" height="54" rx="14" fill="#ddd6fe" stroke="#1e293b" stroke-width="3.5" />
              <line x1="90" y1="6" x2="90" y2="16" stroke="#1e293b" stroke-width="3.5" stroke-linecap="round" />
              <circle cx="90" cy="6" r="4.5" fill="#f43f5e" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="72" cy="39" r="7" fill="#fff" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="108" cy="39" r="7" fill="#fff" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="74" cy="39" r="3" fill="#1e293b" />
              <circle cx="110" cy="39" r="3" fill="#1e293b" />
              <path d="M 76 56 Q 90 64 104 56" fill="none" stroke="#1e293b" stroke-width="3" stroke-linecap="round" />
              <rect x="138" y="24" width="34" height="20" rx="6" [attr.fill]="nodeView.schematic.accessMode === 'write' ? '#fde047' : nodeView.schematic.accessMode === 'test-write' ? '#fed7aa' : '#bae6fd'" stroke="#1e293b" stroke-width="2.5" />
              <text x="155" y="38" text-anchor="middle" class="svg-tiny">{{ nodeView.schematic.accessMode === 'write' ? 'WRITE' : nodeView.schematic.accessMode === 'test-write' ? 'TEST' : 'READ' }}</text>
            </svg>
          }
          @case ('check') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <rect x="16" y="18" width="148" height="50" rx="14" fill="#bbf7d0" stroke="#1e293b" stroke-width="3.5" />
              <circle cx="52" cy="43" r="14" fill="#fff" stroke="#1e293b" stroke-width="3" />
              <path d="M 45 43 L 50 48 L 60 37" fill="none" stroke="#16a34a" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" />
              <rect x="78" y="31" width="70" height="8" rx="4" fill="#1e293b" />
              <rect x="78" y="46" width="52" height="8" rx="4" fill="#15803d" />
            </svg>
          }
          @case ('human') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <circle cx="72" cy="28" r="14" fill="#fecdd3" stroke="#1e293b" stroke-width="3.5" />
              <path d="M 46 72 C 46 52 98 52 98 72 Z" fill="#fda4af" stroke="#1e293b" stroke-width="3.5" stroke-linejoin="round" />
              <rect x="108" y="20" width="52" height="32" rx="10" fill="#fff" stroke="#1e293b" stroke-width="3" />
              <text x="134" y="40" text-anchor="middle" class="svg-label">OK?</text>
            </svg>
          }
          @case ('action') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <rect x="26" y="18" width="128" height="50" rx="14" fill="#a5f3fc" stroke="#1e293b" stroke-width="3.5" />
              <path d="M 54 43 L 78 43 L 94 28 L 122 28 M 78 43 L 94 58 L 122 58" fill="none" stroke="#1e293b" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" />
              <circle cx="54" cy="43" r="6" fill="#06b6d4" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="122" cy="28" r="6" fill="#fde047" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="122" cy="58" r="6" fill="#4ade80" stroke="#1e293b" stroke-width="2.5" />
            </svg>
          }
          @case ('parallel') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <path d="M 18 43 L 58 43 M 58 43 C 78 43 82 22 114 22 L 160 22 M 58 43 C 78 43 82 64 114 64 L 160 64" fill="none" stroke="#1e293b" stroke-width="4" stroke-linecap="round" />
              <circle cx="58" cy="43" r="9" fill="#c7d2fe" stroke="#1e293b" stroke-width="3" />
              <circle cx="152" cy="22" r="7" fill="#818cf8" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="152" cy="64" r="7" fill="#818cf8" stroke="#1e293b" stroke-width="2.5" />
            </svg>
          }
          @case ('join') {
            <svg viewBox="0 0 180 86" class="cartoon-svg">
              <path d="M 20 22 L 66 22 C 98 22 102 43 122 43 L 162 43 M 20 64 L 66 64 C 98 64 102 43 122 43" fill="none" stroke="#1e293b" stroke-width="4" stroke-linecap="round" />
              <circle cx="122" cy="43" r="9" fill="#c7d2fe" stroke="#1e293b" stroke-width="3" />
              <circle cx="28" cy="22" r="7" fill="#818cf8" stroke="#1e293b" stroke-width="2.5" />
              <circle cx="28" cy="64" r="7" fill="#818cf8" stroke="#1e293b" stroke-width="2.5" />
            </svg>
          }
        }
      </div>

      @if (nodeView.schematic.conditionExpr) {
        <div class="schematic-expr"><code>{{ nodeView.schematic.conditionExpr }}</code></div>
      }
      @if (nodeView.schematic.detailLines.length) {
        <ul class="schematic-details">
          @for (line of nodeView.schematic.detailLines; track $index) {
            <li>{{ line }}</li>
          }
        </ul>
      }
      @if (nodeView.hasError) {
        <p class="schematic-error">{{ nodeView.errorMessages[0] }}</p>
      }
    </div>
  `,
  styles: [`
    .schematic-card {
      width: 248px;
      background: #fffdf7;
      border: 3px solid #1e293b;
      border-radius: 16px;
      box-shadow: 5px 5px 0 #1e293b;
      padding: 10px 12px;
      color: #1e293b;
      pointer-events: none;
      font-size: 12px;
    }
    .schematic-header {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
    }
    .schematic-pill {
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 2px 7px;
      border-radius: 999px;
      border: 2px solid #1e293b;
      background: #fef08a;
      white-space: nowrap;
    }
    .schematic-canvas {
      background: #f8fafc;
      border: 2px dashed #94a3b8;
      border-radius: 10px;
      padding: 4px;
      margin-bottom: 6px;
    }
    .cartoon-svg { width: 100%; height: 74px; display: block; }
    .pipe-bg { fill: none; stroke: #1e293b; stroke-width: 4; stroke-linecap: round; }
    .pipe-yes { fill: none; stroke: #16a34a; stroke-width: 3.5; stroke-linecap: round; }
    .pipe-no { fill: none; stroke: #ef4444; stroke-width: 3.5; stroke-linecap: round; }
    .svg-label { font: 800 13px system-ui, sans-serif; fill: #1e293b; }
    .svg-tiny { font: 800 9px system-ui, sans-serif; fill: #1e293b; }
    .svg-branch { font: 800 11px system-ui, sans-serif; }
    .svg-branch.yes { fill: #15803d; }
    .svg-branch.no { fill: #dc2626; }
    .schematic-expr {
      background: #fef9c3;
      border: 2px solid #1e293b;
      border-radius: 8px;
      padding: 3px 6px;
      margin-bottom: 6px;
      font-weight: 700;
    }
    .schematic-details {
      margin: 0;
      padding-left: 16px;
      display: grid;
      gap: 2px;
      color: #334155;
    }
    .schematic-error {
      margin: 6px 0 0;
      padding: 4px 6px;
      border-radius: 8px;
      background: #fee2e2;
      border: 2px solid #dc2626;
      color: #991b1b;
      font-weight: 700;
    }
  `],
})
export class WorkflowNodeSchematicComponent {
  @Input({ required: true }) public nodeView!: CanvasNodeView;

  public get kindTitle(): string {
    const titles: Record<CanvasNodeView['kind'], string> = {
      agent: 'ИИ-Агент',
      check: 'Проверка',
      condition: 'Условие',
      action: 'Действие',
      human: 'Человек',
      parallel: 'Параллель',
      join: 'Слияние',
    };
    return titles[this.nodeView.kind] ?? this.nodeView.kind;
  }
}
