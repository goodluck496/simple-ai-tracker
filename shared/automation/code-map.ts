import type { AgentRun } from './contracts.js';

export const referenceKinds = ['entry', 'change', 'caller', 'test', 'pattern'] as const;
export interface CodeMapDraft {
  references: { file: string; symbol: string; kind: typeof referenceKinds[number]; reason: string }[];
  skills: { id: string; reason: string }[];
}
export interface CodeMap {
  sha: string;
  references: (CodeMapDraft['references'][number] & { line: number; digest: string; indexed: boolean })[];
  skills: CodeMapDraft['skills'];
}

export function developerSkills(run: AgentRun) {
  const nodes = run.settings.workflowGraph?.nodes.filter(n => n.kind === 'agent' && n.role === 'developer') ?? [];
  return (run.skillVersions ?? []).filter(ref => nodes.some(node => node.kind === 'agent' && (node.skillIds?.length
    ? node.skillIds.includes(ref.id) : run.settings.skillBindings?.some(b => b.skillId === ref.id && b.roles.includes('developer')))));
}

export function validateMap(map: CodeMapDraft, run: AgentRun) {
  const text = (x: unknown, limit: number) => typeof x === 'string' && !!x.trim() && x.length <= limit && !/[\x00-\x1f]/.test(x);
  if (!map || !Array.isArray(map.references) || !map.references.length || map.references.length > 32
    || !Array.isArray(map.skills) || map.skills.length > 20) throw new Error('Нужна карта кода с 1–32 ссылками и списком навыков.');
  for (const r of map.references) {
    if (!r || !referenceKinds.includes(r.kind) || !text(r.file, 360) || !text(r.symbol, 160) || !text(r.reason, 500)
      || /[:\\*?]/.test(r.file) || r.file.split('/').some(p => !p || p.startsWith('.') || p === 'node_modules')
      || /\.(md|rst|txt|adoc|pdf)$/i.test(r.file)) throw new Error('Ссылка должна указывать на исходник проекта и точную строку или символ.');
  }
  if (!map.references.some(r => r.kind === 'entry' || r.kind === 'change')) throw new Error('Укажите точку входа или изменения.');
  const allowed = new Set(developerSkills(run).map(s => s.id));
  for (const s of map.skills) {
    if (!s || !allowed.delete(s.id) || !text(s.reason, 400)) throw new Error('Недоступный или повторный навык. Выберите только нужные навыки из каталога.');
  }
}

export function validateVerifiedMap(map: CodeMap, run: AgentRun, sha: string) {
  validateMap(map, run);
  if (map.sha !== sha || map.references.some(r => !Number.isSafeInteger(r.line) || r.line < 1
    || !/^[a-f0-9]{64}$/.test(r.digest) || typeof r.indexed !== 'boolean')) throw new Error('Карта не проверена воркером на текущем SHA.');
}
