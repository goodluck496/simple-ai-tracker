import { asyncList } from '../core/async-list.js';
import type { Repositories } from '../domain/ports.js';
import type { Clock } from './task-service.js';
import { systemClock } from './task-service.js';
import type { Tag, TagWithStats } from '../domain/entities.js';

/** Реестр тегов: используется API, UI и MCP. */
export class TagService {
  public constructor(
    private readonly repos: Repositories,
    private readonly clock: Clock = systemClock,
  ) {}

  public async list(): Promise<TagWithStats[]> {
    return await this.repos.tags.listWithStats();
  }

  public async add(input: { readonly name: string; readonly color?: string; readonly description?: string }): Promise<Tag> {
    const name = (input.name ?? '').trim().toLowerCase();
    if (!name) throw new Error('Название тега не может быть пустым.');
    return await this.repos.tags.upsert(name, input.color ?? '', input.description ?? '', this.clock.now());
  }

  public async update(id: number, patch: { readonly color?: string; readonly description?: string }): Promise<Tag | null> {
    return await this.repos.tags.update(id, patch);
  }

  public async remove(name: string): Promise<boolean> {
    return await this.repos.tags.removeByName(name);
  }

  public async ensure(names: readonly string[]): Promise<Tag[]> {
    const now = this.clock.now();
    return (await asyncList.map(names
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean), async (name) => await this.repos.tags.upsert(name, '', '', now)));
  }
}
