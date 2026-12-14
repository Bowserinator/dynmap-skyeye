import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface OpenDatabaseOptions {
  dbPath: string; // directory path or ':memory:'
  filename?: string; // defaults to 'skyeye.db'
  readonly?: boolean;
}

export class DbConnection {
  readonly db: SqliteDatabase;
  readonly filePath: string;

  constructor(options: OpenDatabaseOptions) {
    if (options.dbPath === ':memory:') {
      this.filePath = ':memory:';
      this.db = new Database(':memory:');
    } else {
      const dir = path.resolve(options.dbPath);
      fs.mkdirSync(dir, { recursive: true });
      this.filePath = path.join(dir, options.filename ?? 'skyeye.db');
      this.db = new Database(this.filePath, {
        readonly: options.readonly ?? false,
      });
    }

    if (!options.readonly) {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
    }
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  close(): void {
    if (this.db.open) {
      this.db.close();
    }
  }
}
