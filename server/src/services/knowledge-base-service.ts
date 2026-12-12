import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  KnowledgeBase,
  KNOWLEDGE_LIMITS,
  type KnowledgeChunk,
  type KnowledgeHit,
  type KnowledgeSource,
  type KnowledgeSourceInput,
} from '../../../shared/automation/knowledge-base.js';

export interface KnowledgeIndexResult {
  uri: string;
  sha256: string;
  chunks: number;
  /** `created` for a new URI, `updated` when the text (and therefore the hash) changed. */
  state: 'created' | 'updated' | 'unchanged';
}

interface KnowledgeFile {
  version: 1;
  workspace: string;
  sources: KnowledgeSource[];
  updatedAt: string;
}

/**
 * File-backed store: one JSON document per workspace. Keeping the index out of the task database means
 * knowledge search never touches a task transaction, and moving to SQL later only replaces this class.
 */
export class KnowledgeBaseService {
  public constructor(private readonly directory: string) {}

  private file(workspace: string): string {
    const safe = workspace.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.directory, `${safe}.json`);
  }

  public list(workspace: string): { uri: string; title: string; kind: string; fetchedAt: string; sha256: string; approved: boolean }[] {
    return this.load(workspace).sources.map(({ uri, title, kind, fetchedAt, sha256, approved }) => ({ uri, title, kind, fetchedAt, sha256, approved }));
  }

  public index(workspace: string, input: Omit<KnowledgeSourceInput, 'workspace'>): KnowledgeIndexResult {
    const source = KnowledgeBase.normalizeSource({ ...input, workspace });
    if (KnowledgeBase.chunk(source).length === 0) throw new Error('Источник не дал ни одного фрагмента для индексации.');
    const file = this.load(workspace);
    const existing = file.sources.find(entry => entry.uri === source.uri);
    if (existing && existing.sha256 === source.sha256 && existing.approved === source.approved) {
      return { uri: source.uri, sha256: source.sha256, chunks: KnowledgeBase.chunk(existing).length, state: 'unchanged' };
    }
    if (!existing && file.sources.length >= KNOWLEDGE_LIMITS.maxSourcesPerWorkspace) {
      throw new Error(`В workspace уже ${KNOWLEDGE_LIMITS.maxSourcesPerWorkspace} источников: удалите лишние перед индексацией.`);
    }
    file.sources = existing
      ? file.sources.map(entry => (entry.uri === source.uri ? source : entry))
      : [...file.sources, source];
    this.save(workspace, file);
    return { uri: source.uri, sha256: source.sha256, chunks: KnowledgeBase.chunk(source).length, state: existing ? 'updated' : 'created' };
  }

  public remove(workspace: string, uri: string): boolean {
    const file = this.load(workspace);
    const next = file.sources.filter(entry => entry.uri !== uri);
    if (next.length === file.sources.length) return false;
    file.sources = next;
    this.save(workspace, file);
    return true;
  }

  public search(workspace: string, query: string, options: { limit?: number; includeUnapproved?: boolean } = {}): KnowledgeHit[] {
    const sources = this.load(workspace).sources.filter(source => options.includeUnapproved || source.approved);
    const chunks: KnowledgeChunk[] = sources.flatMap(source => KnowledgeBase.chunk(source));
    return KnowledgeBase.search(chunks, query, { workspace, limit: options.limit, includeUnapproved: options.includeUnapproved });
  }

  private load(workspace: string): KnowledgeFile {
    const file = this.file(workspace);
    if (!existsSync(file)) return { version: 1, workspace, sources: [], updatedAt: new Date().toISOString() };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as KnowledgeFile;
    if (parsed.version !== 1 || !Array.isArray(parsed.sources)) throw new Error(`Файл базы знаний повреждён: ${file}`);
    return { version: 1, workspace, sources: parsed.sources, updatedAt: parsed.updatedAt };
  }

  /** Atomic write: a crash must never leave a half-written index behind. */
  private save(workspace: string, file: KnowledgeFile): void {
    mkdirSync(this.directory, { recursive: true });
    const target = this.file(workspace);
    const temporary = `${target}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ ...file, workspace, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    renameSync(temporary, target);
  }

  /** Test helper: forget the whole workspace index. */
  public clear(workspace: string): void {
    const file = this.file(workspace);
    if (existsSync(file)) rmSync(file);
  }
}
