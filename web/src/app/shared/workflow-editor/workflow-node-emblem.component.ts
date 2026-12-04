import { Component, Input } from '@angular/core';
import type { AgentRole } from '../../../../../shared/automation/contracts';
import type { WorkflowNodeKind } from '../../../../../shared/automation/workflow-graph';

/**
 * Animated cartoon SVG emblem per node kind and agent role:
 * - developer: spinning interlocking gears
 * - designer: painting brush drawing a stroke
 * - analyst / plan-reviewer: flipping journal pages
 * - tester: bubbling lab flask
 * - reviewer: swaying magnifying glass over code lines
 * - visual-validator: blinking cartoon eye
 * - router: oscillating compass needle
 * - check / condition / action / human / parallel / join: tailored vector emblems
 */
@Component({
  selector: 'sat-workflow-node-emblem',
  standalone: true,
  template: `
    <div class="emblem-box" [class.is-active]="active" [attr.data-theme]="visualType" aria-hidden="true">
      @switch (visualType) {
        @case ('developer') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <g class="spin-cw" style="transform-origin: 15px 22px">
              <circle cx="15" cy="22" r="7" fill="#a78bfa" stroke="#1e293b" stroke-width="2.4" />
              <circle cx="15" cy="22" r="2.5" fill="#fff" stroke="#1e293b" stroke-width="1.8" />
              <path d="M15 12v3M15 29v3M5 22h3M22 22h3M8 15l2 2M20 27l2 2M22 15l-2 2M10 27l-2 2" stroke="#1e293b" stroke-width="2.4" stroke-linecap="round" />
            </g>
            <g class="spin-ccw" style="transform-origin: 28px 13px">
              <circle cx="28" cy="13" r="5" fill="#38bdf8" stroke="#1e293b" stroke-width="2.2" />
              <circle cx="28" cy="13" r="1.8" fill="#fff" stroke="#1e293b" stroke-width="1.5" />
              <path d="M28 6v2M28 18v2M21 13h2M33 13h2" stroke="#1e293b" stroke-width="2.2" stroke-linecap="round" />
            </g>
          </svg>
        }
        @case ('designer') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <path d="M6 31 Q 14 24 22 30 T 35 28" fill="none" stroke="#f43f5e" stroke-width="3.2" stroke-linecap="round" class="paint-stroke" />
            <g class="brush-sway" style="transform-origin: 18px 26px">
              <path d="M27 7 L33 13 L19 27 L13 21 Z" fill="#fde047" stroke="#1e293b" stroke-width="2.3" stroke-linejoin="round" />
              <path d="M13 21 C 9 23 8 28 11 30 C 14 31 18 29 19 27 Z" fill="#ec4899" stroke="#1e293b" stroke-width="2.2" />
            </g>
          </svg>
        }
        @case ('analyst') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <path d="M5 12 Q 12 9 20 13 L20 31 Q 12 28 5 31 Z" fill="#fef3c7" stroke="#1e293b" stroke-width="2.3" stroke-linejoin="round" />
            <path d="M35 12 Q 28 9 20 13 L20 31 Q 28 28 35 31 Z" fill="#fff" stroke="#1e293b" stroke-width="2.3" stroke-linejoin="round" />
            <path d="M20 13 Q 27 8 33 12 L33 29 Q 27 26 20 30 Z" fill="#fde68a" stroke="#1e293b" stroke-width="2" class="page-flip" style="transform-origin: 20px 21px" />
            <line x1="9" y1="18" x2="16" y2="18" stroke="#64748b" stroke-width="2" stroke-linecap="round" />
            <line x1="9" y1="23" x2="15" y2="23" stroke="#64748b" stroke-width="2" stroke-linecap="round" />
          </svg>
        }
        @case ('tester') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <path d="M16 8 H24 M17 8 V16 L9 30 C8 32 9.5 34 12 34 H28 C30.5 34 32 32 31 30 L23 16 V8" fill="#dcfce7" stroke="#1e293b" stroke-width="2.3" stroke-linejoin="round" stroke-linecap="round" />
            <path d="M12 26 H28 L30 31 C30.5 32 29.5 33 28 33 H12 C10.5 33 9.5 32 10 31 Z" fill="#4ade80" />
            <circle cx="17" cy="24" r="2.2" fill="#22c55e" class="bubble-up" />
            <circle cx="23" cy="21" r="1.7" fill="#16a34a" class="bubble-up delay" />
          </svg>
        }
        @case ('reviewer') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <rect x="6" y="8" width="20" height="24" rx="4" fill="#fff" stroke="#1e293b" stroke-width="2.2" />
            <line x1="10" y1="14" x2="21" y2="14" stroke="#94a3b8" stroke-width="2.2" stroke-linecap="round" />
            <line x1="10" y1="19" x2="19" y2="19" stroke="#94a3b8" stroke-width="2.2" stroke-linecap="round" />
            <line x1="10" y1="24" x2="17" y2="24" stroke="#94a3b8" stroke-width="2.2" stroke-linecap="round" />
            <g class="lens-scan" style="transform-origin: 24px 22px">
              <circle cx="24" cy="21" r="7" fill="rgba(56,189,248,0.35)" stroke="#1e293b" stroke-width="2.4" />
              <line x1="29" y1="26" x2="35" y2="33" stroke="#1e293b" stroke-width="3.2" stroke-linecap="round" />
            </g>
          </svg>
        }
        @case ('visual-validator') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <path d="M4 20 Q 20 7 36 20 Q 20 33 4 20 Z" fill="#fff" stroke="#1e293b" stroke-width="2.5" stroke-linejoin="round" />
            <g class="eye-blink" style="transform-origin: 20px 20px">
              <circle cx="20" cy="20" r="6" fill="#38bdf8" stroke="#1e293b" stroke-width="2.2" />
              <circle cx="20" cy="20" r="2.6" fill="#1e293b" />
              <circle cx="22" cy="18" r="1.2" fill="#fff" />
            </g>
          </svg>
        }
        @case ('router') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <circle cx="20" cy="20" r="13" fill="#e0f2fe" stroke="#1e293b" stroke-width="2.4" />
            <g class="needle-sway" style="transform-origin: 20px 20px">
              <polygon points="20,9 24,20 20,18 16,20" fill="#ef4444" stroke="#1e293b" stroke-width="1.6" stroke-linejoin="round" />
              <polygon points="20,31 24,20 20,22 16,20" fill="#3b82f6" stroke="#1e293b" stroke-width="1.6" stroke-linejoin="round" />
            </g>
            <circle cx="20" cy="20" r="2.2" fill="#1e293b" />
          </svg>
        }
        @case ('check') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <g class="spin-cw" style="transform-origin: 20px 20px">
              <circle cx="20" cy="20" r="11" fill="#bbf7d0" stroke="#1e293b" stroke-width="2.4" stroke-dasharray="5 3" />
            </g>
            <path d="M13 20 L18 25 L28 14" fill="none" stroke="#15803d" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        }
        @case ('condition') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <g class="diamond-bob" style="transform-origin: 20px 20px">
              <polygon points="20,5 35,20 20,35 5,20" fill="#fde047" stroke="#1e293b" stroke-width="2.5" stroke-linejoin="round" />
              <text x="20" y="24" text-anchor="middle" font-size="13" font-weight="900" fill="#1e293b">?</text>
            </g>
          </svg>
        }
        @case ('mcp_call') {
          <!-- MCP Function: pulsing connector plug -->
          <svg viewBox="0 0 36 36" class="emblem-svg">
            <rect x="11" y="13" width="14" height="10" rx="3" fill="#c084fc" stroke="#1e293b" stroke-width="2" />
            <line x1="15" y1="7" x2="15" y2="13" stroke="#1e293b" stroke-width="2.5" stroke-linecap="round" />
            <line x1="21" y1="7" x2="21" y2="13" stroke="#1e293b" stroke-width="2.5" stroke-linecap="round" />
            <line x1="18" y1="23" x2="18" y2="30" stroke="#1e293b" stroke-width="2.5" stroke-linecap="round" />
            <circle cx="18" cy="18" r="2.2" fill="#fef08a" class="bolt-pulse" />
          </svg>
        }
        @case ('shell_command') {
          <!-- Shell Function: terminal with blinking cursor -->
          <svg viewBox="0 0 36 36" class="emblem-svg">
            <rect x="5" y="7" width="26" height="22" rx="4" fill="#1e293b" stroke="#0f172a" stroke-width="2" />
            <path d="M10 14 L15 18 L10 22" fill="none" stroke="#4ade80" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
            <line x1="18" y1="22" x2="25" y2="22" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round" class="bolt-pulse" />
          </svg>
        }
        @case ('http_request') {
          <!-- HTTP Function: broadcasting signal antenna -->
          <svg viewBox="0 0 36 36" class="emblem-svg">
            <line x1="18" y1="15" x2="18" y2="30" stroke="#1e293b" stroke-width="2.4" stroke-linecap="round" />
            <circle cx="18" cy="14" r="3" fill="#38bdf8" stroke="#1e293b" stroke-width="2" />
            <path d="M11 9 A10 10 0 0 0 11 19" fill="none" stroke="#0284c7" stroke-width="2" stroke-linecap="round" class="bolt-pulse" />
            <path d="M25 9 A10 10 0 0 1 25 19" fill="none" stroke="#0284c7" stroke-width="2" stroke-linecap="round" class="bolt-pulse" />
          </svg>
        }
        @case ('action') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <polygon points="22,5 10,22 19,22 17,35 30,18 21,18" fill="#38bdf8" stroke="#1e293b" stroke-width="2.4" stroke-linejoin="round" class="bolt-pulse" />
          </svg>
        }
        @case ('human') {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <circle cx="20" cy="13" r="6" fill="#fecdd3" stroke="#1e293b" stroke-width="2.4" />
            <path d="M9 33 C 9 23 31 23 31 33 Z" fill="#fb7185" stroke="#1e293b" stroke-width="2.4" stroke-linejoin="round" />
          </svg>
        }
        @default {
          <svg viewBox="0 0 40 40" class="emblem-svg">
            <path d="M7 20 H16 M16 20 L28 11 M16 20 L28 29" fill="none" stroke="#1e293b" stroke-width="3" stroke-linecap="round" />
            <circle cx="16" cy="20" r="4" fill="#818cf8" stroke="#1e293b" stroke-width="2" />
            <circle cx="29" cy="11" r="3.5" fill="#c7d2fe" stroke="#1e293b" stroke-width="2" />
            <circle cx="29" cy="29" r="3.5" fill="#c7d2fe" stroke="#1e293b" stroke-width="2" />
          </svg>
        }
      }
    </div>
  `,
  styles: [`
    .emblem-box {
      width: 38px;
      height: 38px;
      flex-shrink: 0;
      border-radius: 12px;
      border: 2.5px solid #1e293b;
      background: #ffffff;
      box-shadow: 2px 2px 0 #1e293b;
      display: grid;
      place-items: center;
      overflow: hidden;
    }
    .emblem-svg { width: 34px; height: 34px; display: block; }

    .spin-cw { animation: emblem-spin 6s linear infinite; }
    .spin-ccw { animation: emblem-spin-rev 4.5s linear infinite; }
    .is-active .spin-cw { animation-duration: 1.6s; }
    .is-active .spin-ccw { animation-duration: 1.2s; }

    .brush-sway { animation: emblem-brush 2.4s ease-in-out infinite; }
    .is-active .brush-sway { animation-duration: 0.9s; }
    .paint-stroke { stroke-dasharray: 42; animation: emblem-draw 2.4s ease-in-out infinite; }

    .page-flip { animation: emblem-flip 2.6s ease-in-out infinite; }
    .is-active .page-flip { animation-duration: 1s; }

    .bubble-up { animation: emblem-bubble 2s ease-in-out infinite; }
    .bubble-up.delay { animation-delay: 0.7s; }

    .lens-scan { animation: emblem-lens 2.8s ease-in-out infinite; }
    .eye-blink { animation: emblem-blink 3.4s ease-in-out infinite; }
    .needle-sway { animation: emblem-needle 2.5s ease-in-out infinite; }
    .diamond-bob { animation: emblem-bob 2.2s ease-in-out infinite; }
    .bolt-pulse { animation: emblem-pulse 1.8s ease-in-out infinite; }

    @keyframes emblem-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes emblem-spin-rev { from { transform: rotate(360deg); } to { transform: rotate(0deg); } }
    @keyframes emblem-brush { 0%, 100% { transform: rotate(-10deg) translateX(-2px); } 50% { transform: rotate(12deg) translateX(3px); } }
    @keyframes emblem-draw { 0%, 100% { stroke-dashoffset: 36; } 50% { stroke-dashoffset: 0; } }
    @keyframes emblem-flip { 0%, 100% { transform: scaleX(1); } 50% { transform: scaleX(-0.75); } }
    @keyframes emblem-bubble { 0%, 100% { transform: translateY(2px); opacity: 0.4; } 50% { transform: translateY(-6px); opacity: 1; } }
    @keyframes emblem-lens { 0%, 100% { transform: translate(-2px, -2px); } 50% { transform: translate(3px, 2px); } }
    @keyframes emblem-blink { 0%, 44%, 56%, 100% { transform: scaleY(1); } 50% { transform: scaleY(0.12); } }
    @keyframes emblem-needle { 0%, 100% { transform: rotate(-22deg); } 50% { transform: rotate(22deg); } }
    @keyframes emblem-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2.5px); } }
    @keyframes emblem-pulse { 0%, 100% { opacity: 0.85; } 50% { opacity: 1; filter: drop-shadow(0 0 4px #38bdf8); } }

    @media (prefers-reduced-motion: reduce) {
      .spin-cw, .spin-ccw, .brush-sway, .paint-stroke, .page-flip,
      .bubble-up, .lens-scan, .eye-blink, .needle-sway, .diamond-bob, .bolt-pulse {
        animation: none !important;
      }
    }
  `],
})
export class WorkflowNodeEmblemComponent {
  @Input({ required: true }) public kind!: WorkflowNodeKind;
  @Input() public role?: AgentRole;
  @Input() public action?: string;
  @Input() public active = false;

  public get visualType(): string {
    if (this.kind === 'agent') {
      if (this.role === 'plan-reviewer') return 'analyst';
      return this.role ?? 'developer';
    }
    if (this.kind === 'action' && (this.action === 'mcp_call' || this.action === 'shell_command' || this.action === 'http_request')) {
      return this.action;
    }
    return this.kind;
  }
}
