export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowId: number;
}

export interface SqlStatement {
  run(params?: readonly SqlValue[]): Promise<SqlRunResult>;
  get<T>(params?: readonly SqlValue[]): Promise<T | undefined>;
  all<T>(params?: readonly SqlValue[]): Promise<T[]>;
}

export interface SqlDatabase {
  readonly queries: import('./async-database.js').AsyncDatabase;
  waitForQueue?(): Promise<void>;
  /** Выполняет один или несколько SQL-стейтментов без параметров (DDL, PRAGMA). */
  exec(sql: string): Promise<void>;
  /** Готовит запрос (реализации кэшируют подготовленные стейтменты). */
  prepare(sql: string): SqlStatement;
  /** Выполняет функцию в транзакции; вложенные вызовы переиспользуют внешнюю. */
  transaction<T>(fn: () => T | Promise<T>, readOnly?: boolean): Promise<T>;
  /**
   * Создаёт консистентный снимок базы в отдельный файл.
   * Работает на «живой» базе: снимок атомарный, без WAL-сайдкаров и без остановки сервера.
   */
  backupTo(targetPath: string): Promise<void>;
  /** Текущая версия схемы (PRAGMA user_version). */
  getSchemaVersion(): Promise<number>;
  /** Устанавливает версию схемы (PRAGMA user_version). */
  setSchemaVersion(version: number): Promise<void>;
  /** Путь к файлу БД или ':memory:'. */
  readonly location: string;
  close(): Promise<void>;
}

export interface SqlDatabaseOptions {
  /** Путь к файлу БД или ':memory:'. */
  readonly file: string;
  /** Только чтение (для экспорта/аудита). */
  readonly readOnly?: boolean;
}

export interface SqlDatabaseFactory {
  open(options: SqlDatabaseOptions): SqlDatabase;
}
