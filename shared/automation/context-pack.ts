import { referenceKinds, type CodeMapDraft } from './code-map.js';

export interface ContextPackReference {
  file: string;
  symbol: string;
  line: number;
  kind: typeof referenceKinds[number];
  reason: string;
}

export interface ContextPack {
  sha: string;
  references: ContextPackReference[];
  skills?: CodeMapDraft['skills'];
  decisions?: string[];
  checks?: string[];
  nextStep?: string;
  omitted?: string[];
}

export type ContextPackInput = ContextPack;

export const CONTEXT_PACK_LIMITS = {
  maxChars: 4000,
  maxReferences: 32,
  maxSkills: 20,
  maxDecisions: 6,
  maxChecks: 6,
  maxOmitted: 32,
  maxFileChars: 360,
  maxSymbolChars: 160,
  maxReasonChars: 500,
  maxSkillIdChars: 160,
  maxSkillReasonChars: 400,
  maxItemChars: 220,
  maxNextStepChars: 300,
  maxOmittedItemChars: 525,
} as const;

const PACK_KEYS = new Set(['sha', 'references', 'skills', 'decisions', 'checks', 'nextStep', 'omitted']);
const REF_KEYS = new Set(['file', 'symbol', 'line', 'kind', 'reason']);
const SKILL_KEYS = new Set(['id', 'reason']);
const FORBIDDEN_TEXT = /[\r\n\x00-\x1f]|```|~~~/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCleanString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !FORBIDDEN_TEXT.test(value);
}

function isValidSourceFile(file: string): boolean {
  return isCleanString(file, CONTEXT_PACK_LIMITS.maxFileChars)
    && !/[:\\*?]/.test(file)
    && !file.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules')
    && !/\.(md|rst|txt|adoc|pdf)$/i.test(file);
}

function sanitizeText(value: string, max: number): string {
  const cleaned = value
    .replace(/[\r\n\x00-\x1f]+/g, ' ')
    .replace(/```|~~~/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= max) return cleaned;
  return max > 1 ? cleaned.slice(0, max - 1).trimEnd() + '…' : cleaned.slice(0, max);
}

function uniqueCleanList(items: string[] | undefined, maxItems: number, maxChars: number): string[] {
  if (!items?.length) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const text = sanitizeText(raw, maxChars);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

function fitString(base: ContextPack, key: 'nextStep', value: string, maxChars: number): string | undefined {
  if (!value) return undefined;
  if (JSON.stringify({ ...base, [key]: value }).length <= maxChars) return value;
  let low = 16;
  let high = value.length - 1;
  let best: string | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = value.slice(0, mid - 1).trimEnd() + '…';
    if (JSON.stringify({ ...base, [key]: candidate }).length <= maxChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function fitStringList(
  base: ContextPack,
  key: 'decisions' | 'checks' | 'omitted',
  items: string[],
  maxChars: number,
): string[] | undefined {
  if (!items.length) return undefined;
  const kept: string[] = [];
  for (const item of items) {
    const next = [...kept, item];
    if (JSON.stringify({ ...base, [key]: next }).length <= maxChars) {
      kept.push(item);
      continue;
    }
    let low = 16;
    let high = item.length - 1;
    let best: string | undefined;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const candidate = item.slice(0, mid - 1).trimEnd() + '…';
      if (JSON.stringify({ ...base, [key]: [...kept, candidate] }).length <= maxChars) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best) kept.push(best);
    break;
  }
  return kept.length ? kept : undefined;
}

export function validateContextPack(value: unknown, maxChars: number = CONTEXT_PACK_LIMITS.maxChars): ContextPack {
  if (!isPlainObject(value)) throw new Error('Context pack must be an object.');
  for (const key of Object.keys(value)) {
    if (!PACK_KEYS.has(key)) throw new Error(`Context pack contains unknown field: ${key}.`);
  }
  if (typeof value.sha !== 'string' || !/^[a-f0-9]{7,64}$/i.test(value.sha)) {
    throw new Error('Context pack requires a valid git SHA.');
  }
  if (!Array.isArray(value.references) || value.references.length > CONTEXT_PACK_LIMITS.maxReferences) {
    throw new Error('Context pack references must be an array of at most 32 items.');
  }
  for (const ref of value.references) {
    if (!isPlainObject(ref)) throw new Error('Context pack reference must be an object.');
    for (const key of Object.keys(ref)) {
      if (!REF_KEYS.has(key)) throw new Error(`Context pack reference contains unknown field: ${key}.`);
    }
    if (!referenceKinds.includes(ref.kind as typeof referenceKinds[number])
      || !Number.isSafeInteger(ref.line) || (ref.line as number) < 1
      || !isValidSourceFile(ref.file as string)
      || !isCleanString(ref.symbol, CONTEXT_PACK_LIMITS.maxSymbolChars)
      || !isCleanString(ref.reason, CONTEXT_PACK_LIMITS.maxReasonChars)) {
      throw new Error('Context pack contains an invalid code reference.');
    }
  }
  if (value.skills !== undefined) {
    if (!Array.isArray(value.skills) || value.skills.length > CONTEXT_PACK_LIMITS.maxSkills) {
      throw new Error('Context pack skills must be an array of at most 20 items.');
    }
    const seen = new Set<string>();
    for (const skill of value.skills) {
      if (!isPlainObject(skill)) throw new Error('Context pack skill must be an object.');
      for (const key of Object.keys(skill)) {
        if (!SKILL_KEYS.has(key)) throw new Error(`Context pack skill contains unknown field: ${key}.`);
      }
      if (!isCleanString(skill.id, CONTEXT_PACK_LIMITS.maxSkillIdChars)
        || !isCleanString(skill.reason, CONTEXT_PACK_LIMITS.maxSkillReasonChars)
        || seen.has(skill.id)) {
        throw new Error('Context pack contains an invalid or duplicate skill.');
      }
      seen.add(skill.id);
    }
  }
  for (const [field, maxItems, maxLen] of [
    ['decisions', CONTEXT_PACK_LIMITS.maxDecisions, CONTEXT_PACK_LIMITS.maxItemChars],
    ['checks', CONTEXT_PACK_LIMITS.maxChecks, CONTEXT_PACK_LIMITS.maxItemChars],
    ['omitted', CONTEXT_PACK_LIMITS.maxOmitted, CONTEXT_PACK_LIMITS.maxOmittedItemChars],
  ] as const) {
    const list = value[field];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > maxItems || list.some(item => !isCleanString(item, maxLen))) {
      throw new Error(`Context pack field ${field} is invalid.`);
    }
  }
  if (value.nextStep !== undefined && !isCleanString(value.nextStep, CONTEXT_PACK_LIMITS.maxNextStepChars)) {
    throw new Error('Context pack nextStep is invalid.');
  }
  const omitted = value.omitted as string[] | undefined;
  if (!value.references.length && !(omitted && omitted.length)) {
    throw new Error('Context pack must contain at least one reference or omitted diagnostic.');
  }
  if (JSON.stringify(value).length > maxChars) {
    throw new Error(`Context pack exceeds ${maxChars} characters.`);
  }
  return value as unknown as ContextPack;
}

export function buildContextPack(input: ContextPackInput, maxChars: number = CONTEXT_PACK_LIMITS.maxChars): ContextPack {
  const sha = input.sha.trim();
  const references: ContextPackReference[] = input.references
    .slice(0, CONTEXT_PACK_LIMITS.maxReferences)
    .map(ref => ({
      file: sanitizeText(ref.file, CONTEXT_PACK_LIMITS.maxFileChars),
      symbol: sanitizeText(ref.symbol, CONTEXT_PACK_LIMITS.maxSymbolChars),
      line: ref.line,
      kind: ref.kind,
      reason: sanitizeText(ref.reason, CONTEXT_PACK_LIMITS.maxReasonChars),
    }));

  const pack: ContextPack = { sha, references };

  // Shrink reference reasons first if base references exceed maxChars.
  if (JSON.stringify(pack).length > maxChars && pack.references.length) {
    for (const limit of [160, 80, 32]) {
      if (JSON.stringify(pack).length <= maxChars) break;
      for (const ref of pack.references) ref.reason = sanitizeText(ref.reason, limit);
    }
    while (pack.references.length > 1 && JSON.stringify(pack).length > maxChars) {
      pack.references.pop();
    }
  }

  if (input.skills?.length) {
    const seen = new Set<string>();
    const kept: CodeMapDraft['skills'] = [];
    for (const skill of input.skills) {
      const id = sanitizeText(skill.id, CONTEXT_PACK_LIMITS.maxSkillIdChars);
      const reason = sanitizeText(skill.reason, CONTEXT_PACK_LIMITS.maxSkillReasonChars);
      if (!id || !reason || seen.has(id)) continue;
      if (kept.length >= CONTEXT_PACK_LIMITS.maxSkills) break;
      const next = [...kept, { id, reason }];
      if (JSON.stringify({ ...pack, skills: next }).length <= maxChars) {
        seen.add(id);
        kept.push({ id, reason });
      }
    }
    if (kept.length) pack.skills = kept;
  }

  const omitted = fitStringList(
    pack,
    'omitted',
    uniqueCleanList(input.omitted, CONTEXT_PACK_LIMITS.maxOmitted, CONTEXT_PACK_LIMITS.maxOmittedItemChars),
    maxChars,
  );
  if (omitted) pack.omitted = omitted;

  if (input.nextStep) {
    const nextStep = fitString(pack, 'nextStep', sanitizeText(input.nextStep, CONTEXT_PACK_LIMITS.maxNextStepChars), maxChars);
    if (nextStep) pack.nextStep = nextStep;
  }

  const decisions = fitStringList(
    pack,
    'decisions',
    uniqueCleanList(input.decisions, CONTEXT_PACK_LIMITS.maxDecisions, CONTEXT_PACK_LIMITS.maxItemChars),
    maxChars,
  );
  if (decisions) pack.decisions = decisions;

  const checks = fitStringList(
    pack,
    'checks',
    uniqueCleanList(input.checks, CONTEXT_PACK_LIMITS.maxChecks, CONTEXT_PACK_LIMITS.maxItemChars),
    maxChars,
  );
  if (checks) pack.checks = checks;

  return validateContextPack(pack, maxChars);
}

export function formatContextPack(pack: ContextPack): string {
  const lines = [
    'Context Pack (verified references; current worktree source is authoritative; recheck changed files and dependencies):',
    `SHA: ${pack.sha}`,
  ];
  if (pack.references.length) {
    lines.push('References:');
    for (const ref of pack.references) {
      lines.push(`- ${ref.file}#${ref.symbol} (L${ref.line}, ${ref.kind}): ${ref.reason}`);
    }
  }
  if (pack.skills?.length) {
    lines.push(`Skills: ${pack.skills.map(skill => `${skill.id} (${skill.reason})`).join('; ')}`);
  }
  if (pack.decisions?.length) {
    lines.push('Decisions:');
    for (const decision of pack.decisions) lines.push(`- ${decision}`);
  }
  if (pack.checks?.length) {
    lines.push('Checks:');
    for (const check of pack.checks) lines.push(`- ${check}`);
  }
  if (pack.nextStep) {
    lines.push(`Next step: ${pack.nextStep}`);
  }
  if (pack.omitted?.length) {
    lines.push(`Omitted stale references: ${pack.omitted.join(', ')}`);
  }
  return lines.join('\n');
}
