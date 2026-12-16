import { executeAsync, executeSync, type Plan } from '../repository-plan.js';
import type { Repositories } from '../../domain/ports.js';
import type { SqlDatabase } from '../sql-database.js';
import { TaskQueryRepositoryPlan, TaskRepositoryPlan } from './task.repository.js';
import { CommentRepositoryPlan } from './comment.repository.js';
import { QuestionRepositoryPlan } from './question.repository.js';
import { AttachmentRepositoryPlan } from './attachment.repository.js';
import { ImageRepositoryPlan } from './image.repository.js';
import { TagRepositoryPlan } from './tag.repository.js';
import { LinkRepositoryPlan } from './link.repository.js';
import { EventRepositoryPlan } from './event.repository.js';
import { SqliteFts5SearchIndex, PostgresFullTextSearchIndex } from './search.index.js';
import { MetaRepositoryPlan } from './meta.repository.js';

/** Собирает репозитории над одним соединением. */
export function plans(db: SqlDatabase) {
  return {
    tasks: new TaskRepositoryPlan(),
    taskQueries: new TaskQueryRepositoryPlan(),
    comments: new CommentRepositoryPlan(),
    questions: new QuestionRepositoryPlan(),
    attachments: new AttachmentRepositoryPlan(),
    images: new ImageRepositoryPlan(),
    links: new LinkRepositoryPlan(),
    events: new EventRepositoryPlan(),
    tags: new TagRepositoryPlan(),
    search: db.location === 'postgres' ? new PostgresFullTextSearchIndex() : new SqliteFts5SearchIndex(),
    meta: new MetaRepositoryPlan(),
  };
}

type Methods<T, Async extends boolean> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Async extends true ? Promise<R> : R : never;
};
type Store<Async extends boolean> = { [K in keyof Repositories]: Methods<Repositories[K], Async> };
export type AsyncRepositories = Store<true>;
type Plans = { [K in keyof Repositories]: {
  [M in keyof Repositories[K]]: Repositories[K][M] extends (...args: infer A) => infer R
    ? (...args: A) => Plan<R> : never;
} };

const mutations = new Set(['insert','update','delete','add','remove','set','answer','removeById',
  'removeAttachment','replaceForTask','upsert','removeByName','attachToTask','detachFromTask',
  'replaceTaskTags','reindexTask','removeTask','rebuildAll']);

function bind<Async extends boolean>(db: SqlDatabase, asyncMode: Async): Store<Async> {
  const definitions: Plans = plans(db);
  const store: Record<string,object> = {};
  for (const [name, repo] of Object.entries(definitions)) {
    store[name] = new Proxy(repo, {
      get(target, key) {
        const method = Reflect.get(target,key);
        if (typeof method !== 'function') return method;
        return (...args: unknown[]) => {
          const plan = method.apply(target,args);
          const write = mutations.has(String(key));
          if (asyncMode) return executeAsync(db,plan,write);
          return write ? db.transaction(() => executeSync(db,plan)) : executeSync(db,plan);
        };
      },
    });
  }
  return store as Store<Async>;
}

export function createRepositories(db: SqlDatabase): Repositories { return bind(db,false); }
export function createAsyncRepositories(db: SqlDatabase): AsyncRepositories { return bind(db,true); }
