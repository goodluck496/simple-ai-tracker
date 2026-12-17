import { Component, EventEmitter, Input, Output } from '@angular/core';
import { PanelModule } from 'primeng/panel';
import { TaskRoutingComponent } from './task-routing.component';
import { WorkflowEditorComponent } from '../../shared/workflow-editor/workflow-editor.component';
import type { WorkflowGraph } from '../../../../../shared/automation/workflow-graph';
import type { AgentRun, AutomationSettings } from '../../../../../shared/automation/contracts';

@Component({
  selector: 'sat-pipeline-flow',
  standalone: true,
  imports: [TaskRoutingComponent, WorkflowEditorComponent, PanelModule],
  templateUrl: './pipeline-flow.component.html',
  styleUrl: './pipeline-flow.component.scss',
})
export class PipelineFlowComponent {
  @Input({ required: true }) public settings!: AutomationSettings;
  @Input() public run?: AgentRun;
  @Input() public editable = false;
  @Input() public browserEditable = true;
  @Output() public readonly graphCommitted = new EventEmitter<WorkflowGraph>();
  @Output() public readonly settingsChanged = new EventEmitter<void>();
}
