import { name as name001, sql as sql001, version as version001 } from './001-initial.js';
import { name as name002, sql as sql002, version as version002 } from './002-automation.js';
import { name as name003, sql as sql003, version as version003 } from './003-run-archive.js';
import { name as name004, sql as sql004, version as version004 } from './004-task-execution-trust.js';
import { version as version005, name as name005, sql as sql005 } from './005-automation-improvements.js';
import { version as version006, name as name006, sql as sql006 } from './006-stage-audit.js';

import * as agentContext from './007-agent-context.js';
import * as roadmapPyramid from './008-roadmap-pyramid.js';
import * as roadmapPyramidTags from './009-roadmap-pyramid-tags.js';

import * as runColumns from './010-run-columns.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly postgres?: string;
}

/**
 * Реестр миграций. Порядок строго по возрастанию version.
 * Новая миграция = новый файл + запись в этом массиве.
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: version001, name: name001, sql: sql001 },
  { version: version002, name: name002, sql: sql002 },
  { version: version003, name: name003, sql: sql003 },
  { version: version004, name: name004, sql: sql004 },
  { version: version005, name: name005, sql: sql005 },
  { version: version006, name: name006, sql: sql006 },
  agentContext,
  roadmapPyramid,
  roadmapPyramidTags,
  runColumns,
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0);
