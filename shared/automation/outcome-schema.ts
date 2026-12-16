import { referenceKinds } from './code-map.js';

/** Structured CLI output: named fields cannot be buried inside a prose summary. */
export const AGENT_OUTCOME_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'changes_requested', 'questions', 'blocked'] },
    summary: { type: 'string' },
    questions: { type: 'array', items: { type: 'string' } },
    plan: { type: 'string' },
    commitMessage: { type: 'string' },
    usedSkills: { type: 'array', items: { type: 'string' } },
    screenshots: { type: 'array', items: { type: 'string' } },
    decomposition: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { key: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, plan: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        touchedFiles: { type: ['array', 'null'], items: { type: 'string' } } },
      required: ['key', 'title', 'description', 'plan', 'dependsOn', 'touchedFiles'] } },
  },
  required: ['verdict', 'summary', 'questions', 'plan', 'commitMessage', 'decomposition', 'screenshots', 'usedSkills'],
} as const;


export function outcomeSchema(withMap?: boolean) {
  if (!withMap) return AGENT_OUTCOME_SCHEMA;
  const text = { type: 'string' };
  const list = (properties: Record<string, unknown>) => ({ type: 'array', items: {
    type: 'object', properties, additionalProperties: false, required: Object.keys(properties),
  } });
  const codeMap = { type: 'object', additionalProperties: false, required: ['references', 'skills'], properties: {
    references: list({ file: text, symbol: text, kind: { type: 'string', enum: referenceKinds }, reason: text }),
    skills: list({ id: text, reason: text }),
  } };
  return { ...AGENT_OUTCOME_SCHEMA, properties: { ...AGENT_OUTCOME_SCHEMA.properties, codeMap },
    required: [...AGENT_OUTCOME_SCHEMA.required, 'codeMap'] };
}
